'use client'

// Run and Report execution detail view with live streaming, minimalist report tabs, and screenshot lightbox.
// Main entry point: RunExecutionView.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import {
  Scorecard,
  IssueDeltaPills,
  getIssueDeltaSegments,
  hasIssueDeltaChanges,
} from '@/components/domain/report/Scorecard'
import { FixedIssuesCard } from '@/components/domain/report/FixedIssuesCard'
import { TestedList } from '@/components/domain/report/TestedList'
import { IssueCard } from '@/components/domain/report/IssueCard'
import { ActivityTimeline } from '@/components/domain/report/ActivityTimeline'
import { SiteInfoPanel } from '@/components/domain/report/SiteInfoPanel'
import { RunUsageCard } from '@/components/domain/report/RunUsageCard'
import {
  ScreenshotLightbox,
  type ScreenshotCapture,
} from '@/components/domain/report/ScreenshotLightbox'
import {
  buildReportModel,
  extractAutoStepId,
  redactSensitiveText,
  resolveStepScreenshotUrl,
  type FindingLike,
  type IssueView,
} from '@/lib/reportModel'
import { fetchIssueTaskDraft } from '@/lib/apiClient'
import { useUIStore } from '@/stores/ui.store'
import { toast } from 'sonner'
import type { LivePointerEvent, LiveThoughtEvent } from '@/lib/socket'
import type { Run, StepLog } from '@/mocks/data/runs.mock'
import type {
  CredentialPrompt,
  CredentialResponse,
  OtpPrompt,
  OtpResponse,
  RunOverviewSummary,
  RunUsageSummary,
  SiteInfoSummary,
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
  const legacyRequestedFields = (prompt as CredentialPrompt & { requestedFields?: string[] }).requestedFields
  const requiredFields: Array<'username' | 'password'> =
    prompt.requiredFields?.length
      ? prompt.requiredFields
      : legacyRequestedFields?.length
        ? legacyRequestedFields.map((f) => (f === 'password' ? 'password' : 'username'))
        : ['username', 'password']
  const showUsernameField = requiredFields.includes('username')
  const showPasswordField = requiredFields.includes('password')
  const isEmailOnly = showUsernameField && !showPasswordField
  const isPasswordOnly = !showUsernameField && showPasswordField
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
  const showCustomForm = isRegistration || !hasSaved || customMode
  const cardTitle = hasRetryError
    ? isRegistration
      ? isPasswordRejected
        ? 'Password Rejected — Enter a Valid Password'
        : isDuplicateEmailError
          ? 'Email Already Registered — Enter a New Email'
          : 'Registration Error — Update Details'
      : 'Login Failed — Check Credentials'
    : isRegistration
      ? isEmailOnly
        ? 'Enter Email to Continue'
        : isPasswordOnly
          ? 'Enter Password to Continue'
          : 'Registration Input'
      : showCustomForm && isEmailOnly
        ? 'Enter Email to Continue'
        : showCustomForm && isPasswordOnly
          ? 'Enter Password to Sign In'
          : 'Select Account'

  const isEmailValid = !showUsernameField || (Boolean(username.trim()) && !isSameAsRejectedEmail)
  const isPasswordValid = !showPasswordField || Boolean(password)
  const canSubmitCustom = isEmailValid && isPasswordValid && !busy

  function handleCustomSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedUser = username.trim()
    const rawPass = password
    const trimmedRole = roleName.trim()
    if (!canSubmitCustom) return
    setPassword('')
    setShowPassword(false)
    onSubmit({
      action: 'use_custom',
      ...(showUsernameField
        ? { username: trimmedUser }
        : prompt.prefillEmail?.trim()
          ? { username: prompt.prefillEmail.trim() }
          : {}),
      ...(showPasswordField ? { password: rawPass } : {}),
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
              ? isEmailOnly
                ? 'Enter your email to register (saved after signup succeeds), or skip to use dummy details.'
                : isPasswordOnly
                  ? 'Enter a password to continue registration (saved after signup succeeds), or skip to use dummy details.'
                  : 'Enter credentials to register with (saved to Website Config only if signup succeeds), or skip to use dummy details.'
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
                isRegistration && (isEmailOnly || isPasswordOnly)
                  ? 'sm:grid-cols-1'
                  : isRegistration || isEmailOnly || isPasswordOnly
                    ? 'sm:grid-cols-2'
                    : 'sm:grid-cols-3'
              )}
            >
              {showUsernameField && (
                <div className="space-y-1">
                  <label className="block text-[11.5px] font-medium text-[var(--text)]">
                    {isRegistration ? 'Email' : 'Email / Username'}
                  </label>
                  <input
                    type={isRegistration ? 'email' : 'text'}
                    required={showUsernameField}
                    autoFocus={!isPasswordRejected && !isPasswordOnly}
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
              )}

              {showPasswordField && (
                <div className="space-y-1">
                  <label className="block text-[11.5px] font-medium text-[var(--text)]">
                    Password
                  </label>
                  <div className="relative">
                    <input
                      ref={passwordInputRef}
                      type={showPassword ? 'text' : 'password'}
                      required={showPasswordField}
                      autoFocus={isPasswordRejected || isPasswordOnly}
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
              )}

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
                disabled={!canSubmitCustom}
              >
                {isRegistration ? 'Use & Continue' : isEmailOnly ? 'Continue' : 'Continue with Credentials'}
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

function splitThoughtToBullets(rawThought: string): string[] {
  const clean = redactSensitiveText(rawThought).trim()
  if (!clean) return []
  const normalized = clean
    .replace(/\r?\n+/g, '\n')
    .replace(/;\s+/g, '\n')
    .replace(/\b(e\.g|i\.e|vs|etc)\.\s+/gi, '$1.__ABBR__ ')
    .replace(/([.!?])\s+/g, '$1\n')
    .replace(/\.__ABBR__ /g, '. ')

  return normalized
    .split('\n')
    .map((part) => part.replace(/^[-*•]\s+|^\d+\.\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 4)
}

function formatStepBullets(opts: {
  thought: string
  actions: string[]
  blockedReasons?: string[]
  status: 'thinking' | 'passed' | 'failed' | 'skipped'
  resultDetail?: string
  fallbackSummary?: string
}): string[] {
  const bullets = splitThoughtToBullets(opts.thought)
  const seen = new Set(bullets.map((b) => b.toLowerCase()))

  for (const rawAct of opts.actions) {
    const cleanAct = redactSensitiveText(rawAct)
      .replace(/^step_\d+:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleanAct) continue
    const key = cleanAct.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      bullets.push(cleanAct)
    }
  }

  if (opts.actions.length === 0 && opts.blockedReasons && opts.blockedReasons.length > 0) {
    for (const reason of opts.blockedReasons.slice(0, 2)) {
      const cleanReason = redactSensitiveText(reason).replace(/\s+/g, ' ').trim()
      if (cleanReason && !seen.has(cleanReason.toLowerCase())) {
        seen.add(cleanReason.toLowerCase())
        bullets.push(cleanReason)
      }
    }
  }

  if (bullets.length === 0 && opts.fallbackSummary) {
    const cleanFallback = redactSensitiveText(opts.fallbackSummary)
      .replace(/^step_\d+:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleanFallback) bullets.push(cleanFallback)
  }

  if (opts.status !== 'thinking') {
    const rawDetail = redactSensitiveText(opts.resultDetail || '')
      .replace(/\s+/g, ' ')
      .trim()
    const clippedDetail =
      rawDetail.length > 140 ? `${rawDetail.slice(0, 137).trimEnd()}...` : rawDetail
    const fallbackResult =
      opts.status === 'passed'
        ? 'Step passed'
        : opts.status === 'failed'
          ? 'Step failed'
          : 'Step skipped'
    bullets.push(`Result: ${clippedDetail || fallbackResult}`)
  }

  return bullets
}

function TypewriterBullets({
  bullets,
  instant = false,
  status,
  onProgress,
}: {
  bullets: string[]
  instant?: boolean
  status: 'thinking' | 'passed' | 'failed' | 'skipped'
  onProgress?: () => void
}) {
  const [cursor, setCursor] = useState<{ bulletIdx: number; charIdx: number }>(() =>
    instant && bullets.length > 0
      ? { bulletIdx: bullets.length - 1, charIdx: bullets[bullets.length - 1]?.length ?? 0 }
      : { bulletIdx: 0, charIdx: 0 }
  )
  const onProgressRef = useRef(onProgress)
  onProgressRef.current = onProgress

  const bulletsKey = bullets.join('\u0000')
  const bulletsRef = useRef(bullets)
  bulletsRef.current = bullets

  const lastIdx = Math.max(0, bullets.length - 1)
  const isDone =
    instant ||
    bullets.length === 0 ||
    (cursor.bulletIdx >= lastIdx && cursor.charIdx >= (bullets[lastIdx]?.length ?? 0))

  useEffect(() => {
    if (instant || bulletsRef.current.length === 0 || isDone) return
    const timer = setInterval(() => {
      const currentBullets = bulletsRef.current
      setCursor((prev) => {
        if (prev.bulletIdx >= currentBullets.length) {
          const endIdx = Math.max(0, currentBullets.length - 1)
          return { bulletIdx: endIdx, charIdx: currentBullets[endIdx]?.length ?? 0 }
        }
        const curText = currentBullets[prev.bulletIdx] ?? ''
        if (prev.charIdx < curText.length) {
          return { bulletIdx: prev.bulletIdx, charIdx: prev.charIdx + 1 }
        }
        if (prev.bulletIdx < currentBullets.length - 1) {
          return { bulletIdx: prev.bulletIdx + 1, charIdx: 0 }
        }
        return prev
      })
    }, 16)
    return () => clearInterval(timer)
  }, [bulletsKey, instant, isDone])

  useEffect(() => {
    if (!instant && bulletsRef.current.length > 0) {
      onProgressRef.current?.()
    }
  }, [cursor.bulletIdx, cursor.charIdx, bulletsKey, instant])

  if (bullets.length === 0) return null

  const activeBulletIdx = instant ? bullets.length - 1 : Math.min(cursor.bulletIdx, bullets.length - 1)
  const visibleBullets = instant ? bullets : bullets.slice(0, activeBulletIdx + 1)

  return (
    <ul className="space-y-1.5 text-[12px] leading-relaxed text-[var(--text)]">
      {visibleBullets.map((fullText, idx) => {
        const isTypingThis = !instant && !isDone && idx === activeBulletIdx
        const shownText =
          instant || idx < activeBulletIdx ? fullText : fullText.slice(0, cursor.charIdx)
        const isResultBullet = fullText.startsWith('Result:')
        const dotCls = isResultBullet
          ? status === 'failed'
            ? 'bg-rose-500'
            : status === 'passed'
              ? 'bg-emerald-500'
              : 'bg-[var(--text-muted)]'
          : 'bg-indigo-500/75'

        return (
          <li key={idx} className="flex items-start gap-2">
            <span className={cn('mt-[7px] h-1.5 w-1.5 rounded-full shrink-0', dotCls)} />
            <span className="min-w-0 break-words">
              {isResultBullet && shownText.length >= 7 ? (
                <>
                  <span className="font-semibold text-[var(--text)]">Result:</span>
                  {shownText.slice(7)}
                </>
              ) : (
                shownText
              )}
              {isTypingThis && (
                <span
                  aria-hidden="true"
                  className="inline-block w-[2px] h-3.5 ml-0.5 align-middle bg-indigo-500 animate-pulse"
                />
              )}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

interface RunExecutionViewProps {
  variant: 'run' | 'report'
  run: Run
  liveFrame?: string | null
  livePointer?: LivePointerEvent | null
  liveThoughts?: LiveThoughtEvent[]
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
  onCreateTaskFromIssue?: (issue: IssueView) => void | Promise<void>
}

type ReportTab = 'summary' | 'tested' | 'validations' | 'issues' | 'activity' | 'siteInfo' | 'video'

export function RunExecutionView({
  variant,
  run,
  liveFrame,
  livePointer,
  liveThoughts = [],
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
  onCreateTaskFromIssue,
}: RunExecutionViewProps) {
  const openFormDrawer = useUIStore((s) => s.openFormDrawer)
  const [activeTab, setActiveTab] = useState<ReportTab>(() =>
    variant === 'report' || isFinishedRun(run.status) ? 'summary' : 'tested'
  )
  const [creatingTaskIssueId, setCreatingTaskIssueId] = useState<string | null>(null)
  const [bugCategoryFilter, setBugCategoryFilter] = useState<string>('all')
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null)
  const [highlightedStepId, setHighlightedStepId] = useState<string | null>(null)
  const [showOtherObservations, setShowOtherObservations] = useState(false)
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const [showLiveStream, setShowLiveStream] = useState(true)
  const [goalExpanded, setGoalExpanded] = useState(false)
  const [goalOverflows, setGoalOverflows] = useState(false)
  const goalTextRef = useRef<HTMLParagraphElement | null>(null)
  const goalText = (run.goal || run.testScope?.goal || '').trim()
  const pointerSeqRef = useRef(0)
  const [visiblePointer, setVisiblePointer] = useState<
    (LivePointerEvent & { seq: number; stage: 'init' | 'active' | 'fade' }) | null
  >(null)
  const frameContainerRef = useRef<HTMLDivElement | null>(null)
  const frameImgRef = useRef<HTMLImageElement | null>(null)
  const [frameRect, setFrameRect] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  const activityScrollRef = useRef<HTMLDivElement | null>(null)
  const isProgrammaticScrollRef = useRef(false)
  const lastActivityScrollTopRef = useRef(0)
  const [userScrolledUp, setUserScrolledUp] = useState(false)

  const capturedRunIdRef = useRef<string | null>(null)
  const initialCompletedKeysRef = useRef<Set<string>>(new Set())
  if (capturedRunIdRef.current !== run.id) {
    capturedRunIdRef.current = run.id
    const initSet = new Set<string>()
    for (const log of run.stepLogs || []) {
      if (!isValidationCheckLog(log)) {
        initSet.add(extractAutoStepId(log) || log.id)
      }
    }
    initialCompletedKeysRef.current = initSet
  }

  const isLive = run.status === 'running' || run.status === 'queued'
  const overview: RunOverviewSummary | null | undefined = run.overview
  const siteInfo: SiteInfoSummary | null = run.report?.summary?.siteInfo ?? run.siteInfo ?? null
  // Read persisted per-run token & credit usage (null for historical runs without telemetry)
  const runUsage: RunUsageSummary | null = run.report?.summary?.usage ?? run.usage ?? null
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

  const scrollActivityToBottom = useCallback((smooth = false) => {
    const el = activityScrollRef.current
    if (!el) return
    isProgrammaticScrollRef.current = true
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
    lastActivityScrollTopRef.current = el.scrollHeight
    requestAnimationFrame(() => {
      isProgrammaticScrollRef.current = false
    })
  }, [])

  const handleActivityScroll = useCallback(() => {
    const el = activityScrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom <= 32
    if (isProgrammaticScrollRef.current) {
      lastActivityScrollTopRef.current = el.scrollTop
      if (nearBottom) setUserScrolledUp(false)
      return
    }
    const scrolledUp = el.scrollTop < lastActivityScrollTopRef.current - 4
    lastActivityScrollTopRef.current = el.scrollTop
    if (nearBottom) {
      setUserScrolledUp(false)
    } else if (scrolledUp || distanceFromBottom > 48) {
      setUserScrolledUp(true)
    }
  }, [])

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

  // Accurate total of minor + raw info-level observations (never collapsed into grouped counts)
  const otherObservationsCount =
    reportModel.otherObservations.length + reportModel.infoFindings.length

  // Ordered sparse list of only steps/validation logs that have an actual screenshot URL
  const allCaptures = useMemo<ScreenshotCapture[]>(() => {
    const timelineByLogId = new Map(reportModel.timeline.map((step) => [step.logId, step]))
    const captures: ScreenshotCapture[] = []

    for (const log of run.stepLogs || []) {
      const timelineStep = timelineByLogId.get(log.id)
      if (timelineStep) {
        if (!timelineStep.screenshotUrl) continue
        captures.push({
          logId: timelineStep.logId,
          autoStepId: timelineStep.autoStepId,
          stepNumber: timelineStep.stepNumber,
          stepRef:
            timelineStep.stepNumber !== null
              ? `Step ${String(timelineStep.stepNumber).padStart(2, '0')}`
              : 'Self-correction',
          title: timelineStep.summary,
          status: timelineStep.status,
          screenshotUrl: timelineStep.screenshotUrl,
          pagePath: timelineStep.pagePath,
          fullUrl: timelineStep.technical.postUrl || timelineStep.technical.preUrl,
          durationMs: timelineStep.durationMs,
          timestamp: timelineStep.timestamp,
        })
        continue
      }

      if (isValidationCheckLog(log)) {
        const shotUrl = resolveStepScreenshotUrl(log)
        if (!shotUrl) continue
        captures.push({
          logId: log.id,
          autoStepId: null,
          stepNumber: null,
          stepRef: 'Validation',
          title: log.action || log.checkPerformed || 'Validation check',
          status: log.status,
          screenshotUrl: shotUrl,
          pagePath: fallbackPath,
          durationMs: log.durationMs,
          timestamp: log.startedAt,
        })
      }
    }

    return captures
  }, [reportModel.timeline, run.stepLogs, fallbackPath])

  const openScreenshotByLogId = useCallback(
    (logId?: string | null, fallbackUrl?: string | null) => {
      if (allCaptures.length === 0) return
      let idx = -1
      if (logId) {
        idx = allCaptures.findIndex((c) => c.logId === logId)
      }
      if (idx === -1 && fallbackUrl) {
        idx = allCaptures.findIndex((c) => c.screenshotUrl === fallbackUrl)
      }
      if (idx >= 0) setLightboxIndex(idx)
    },
    [allCaptures]
  )

  const firstValidationFailureSummary = useMemo(() => {
    for (const group of valSummary.groups) {
      const failedRow = group.rows.find((r) => r.status === 'failed')
      if (failedRow) {
        const detail = failedRow.errors[0]
        return detail ? `${failedRow.ruleName}: ${detail}` : failedRow.ruleName
      }
    }
    return null
  }, [valSummary.groups])

  const primarySteps = useMemo(
    () => (run.stepLogs || []).filter((log) => !isValidationCheckLog(log)),
    [run.stepLogs]
  )
  const blockSteps = primarySteps.length > 0 ? primarySteps : run.stepLogs || []

  const passedCount = blockSteps.filter((l) => l.status === 'passed').length
  const failedCount = blockSteps.filter((l) => l.status === 'failed').length

  const checklistItems = useMemo(
    () => run.testScope?.items ?? [],
    [run.testScope?.items]
  )
  const isDraftingScope = isLive && checklistItems.length === 0 && blockSteps.length === 0
  const hasLiveBudget =
    typeof run.budgetState?.stepsUsed === 'number' &&
    typeof run.budgetState?.maxSteps === 'number'
  const chkPassed = checklistItems.filter((i) => i.status === 'passed').length
  const chkBlocked = checklistItems.filter((i) => i.status === 'blocked').length
  const chkOnlyFailed = checklistItems.filter((i) => i.status === 'failed').length
  const chkSkipped = checklistItems.filter((i) => i.status === 'skipped' || i.status === 'pending').length
  const failedMetricCount = checklistItems.length > 0 ? chkOnlyFailed : failedCount
  const blockedMetricCount = checklistItems.length > 0 ? chkBlocked : 0
  const issueDeltaSegments = getIssueDeltaSegments(reportModel.issueDelta)
  const overviewNextStep = overview?.nextStep ? redactSensitiveText(overview.nextStep) : null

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

  async function handleCreateTaskFromIssue(issue: IssueView) {
    const trackedIssueId = issue.trackedIssueId
    if (!trackedIssueId || creatingTaskIssueId) return

    setCreatingTaskIssueId(trackedIssueId)
    try {
      if (onCreateTaskFromIssue) {
        await onCreateTaskFromIssue(issue)
        return
      }
      const draft = await fetchIssueTaskDraft(trackedIssueId)
      openFormDrawer('create-task', { initialDraft: draft })
    } catch (err: any) {
      toast.error(err?.message || 'Failed to prepare verification task draft')
    } finally {
      setCreatingTaskIssueId(null)
    }
  }

  const latestLiveStep = blockSteps.length > 0 ? blockSteps[blockSteps.length - 1] : null
  const latestLiveUrl =
    (latestLiveStep as any)?.requestSummary?.postUrl ||
    (latestLiveStep as any)?.requestSummary?.preUrl ||
    fallbackPath

  const hasLiveFrame = Boolean(liveFrame)
  const livePointerActiveRef = useRef(false)
  livePointerActiveRef.current = isLive && hasLiveFrame && showLiveStream

  const updateFrameRect = useCallback(() => {
    const img = frameImgRef.current
    if (!img) {
      setFrameRect(null)
      return
    }
    const nw = img.naturalWidth
    const nh = img.naturalHeight
    const cw = img.clientWidth
    const ch = img.clientHeight
    if (!nw || !nh || !cw || !ch) return
    const scale = Math.min(cw / nw, ch / nh)
    const width = nw * scale
    const height = nh * scale
    const left = img.offsetLeft + (cw - width) / 2
    const top = img.offsetTop + (ch - height) / 2
    setFrameRect((prev) =>
      prev &&
      Math.abs(prev.left - left) < 0.5 &&
      Math.abs(prev.top - top) < 0.5 &&
      Math.abs(prev.width - width) < 0.5 &&
      Math.abs(prev.height - height) < 0.5
        ? prev
        : { left, top, width, height }
    )
  }, [])

  useEffect(() => {
    if (!isLive || !hasLiveFrame || !showLiveStream) {
      setFrameRect(null)
      setVisiblePointer(null)
      return
    }
    const img = frameImgRef.current
    const container = frameContainerRef.current
    if (!img && !container) return
    updateFrameRect()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      updateFrameRect()
    })
    if (img) ro.observe(img)
    if (container && container !== img) ro.observe(container)
    return () => ro.disconnect()
  }, [isLive, hasLiveFrame, showLiveStream, liveFrame, updateFrameRect])

  useEffect(() => {
    if (!livePointer || !livePointerActiveRef.current) {
      setVisiblePointer(null)
      return
    }
    const { xPct, yPct } = livePointer
    if (
      !Number.isFinite(xPct) ||
      !Number.isFinite(yPct) ||
      xPct < 0 ||
      xPct > 100 ||
      yPct < 0 ||
      yPct > 100
    ) {
      setVisiblePointer(null)
      return
    }
    const seq = ++pointerSeqRef.current
    setVisiblePointer({ ...livePointer, seq, stage: 'init' })

    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setVisiblePointer((prev) =>
          prev && prev.seq === seq && prev.stage === 'init' ? { ...prev, stage: 'active' } : prev
        )
      })
    })
    const fadeTimer = setTimeout(() => {
      setVisiblePointer((prev) => (prev && prev.seq === seq ? { ...prev, stage: 'fade' } : prev))
    }, 480)
    const clearTimer = setTimeout(() => {
      setVisiblePointer((prev) => (prev && prev.seq === seq ? null : prev))
    }, 720)

    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      clearTimeout(fadeTimer)
      clearTimeout(clearTimer)
    }
  }, [livePointer])

  useEffect(() => {
    setVisiblePointer(null)
  }, [latestLiveUrl])

  const liveActivitySteps = useMemo(() => {
    const checklistTitleById = new Map<string, string>()
    for (const item of checklistItems) {
      checklistTitleById.set(item.id, item.title)
    }
    const thoughtByStepId = new Map<string, LiveThoughtEvent>()
    for (const t of liveThoughts) {
      if (t?.stepId) thoughtByStepId.set(t.stepId, t)
    }

    const entries: Array<{
      key: string
      stepId: string
      stepNumber: number
      status: 'thinking' | 'passed' | 'failed' | 'skipped'
      bullets: string[]
      checklistTitle?: string
      internal: boolean
      instant: boolean
    }> = []
    const consumedStepIds = new Set<string>()

    primarySteps.forEach((log, idx) => {
      const autoId = extractAutoStepId(log)
      const key = autoId || log.id
      if (autoId) consumedStepIds.add(autoId)
      const req = ((log as any)?.requestSummary || {}) as Record<string, any>
      const resp = ((log as any)?.responseSummary || {}) as Record<string, any>
      const matchedThought = autoId ? thoughtByStepId.get(autoId) : undefined
      const status: 'passed' | 'failed' | 'skipped' =
        log.status === 'passed' ? 'passed' : log.status === 'failed' ? 'failed' : 'skipped'
      const thoughtText =
        typeof req.thought === 'string' && req.thought.trim()
          ? req.thought
          : matchedThought?.thought || ''
      const actionList =
        Array.isArray(req.actions) && req.actions.length > 0
          ? req.actions.filter((x: unknown): x is string => typeof x === 'string')
          : matchedThought?.actions || []
      const blockedList = Array.isArray(req.blockedReasons)
        ? req.blockedReasons.filter((x: unknown): x is string => typeof x === 'string')
        : []
      const resultDetail =
        (typeof resp.detail === 'string' && resp.detail) || log.errorMessage || ''
      const checklistItemId =
        (typeof req.checklistItemId === 'string' && req.checklistItemId) ||
        matchedThought?.checklistItemId

      entries.push({
        key,
        stepId: autoId || `step_${idx + 1}`,
        stepNumber: idx + 1,
        status,
        bullets: formatStepBullets({
          thought: thoughtText,
          actions: actionList,
          blockedReasons: blockedList,
          status,
          resultDetail,
          fallbackSummary: log.checkPerformed || log.action,
        }),
        checklistTitle: checklistItemId ? checklistTitleById.get(checklistItemId) : undefined,
        internal: Boolean(req.internal),
        instant: !isLive || initialCompletedKeysRef.current.has(key),
      })
    })

    for (const t of liveThoughts) {
      if (!t?.stepId || consumedStepIds.has(t.stepId)) continue
      entries.push({
        key: t.stepId,
        stepId: t.stepId,
        stepNumber: entries.length + 1,
        status: 'thinking',
        bullets: formatStepBullets({
          thought: t.thought || '',
          actions: Array.isArray(t.actions) ? t.actions : [],
          status: 'thinking',
        }),
        checklistTitle: t.checklistItemId ? checklistTitleById.get(t.checklistItemId) : undefined,
        internal: false,
        instant: false,
      })
    }

    return entries
  }, [primarySteps, liveThoughts, checklistItems, isLive])

  useEffect(() => {
    if (isLive && !userScrolledUp && liveActivitySteps.length > 0) {
      scrollActivityToBottom(false)
    }
  }, [isLive, userScrolledUp, liveActivitySteps.length, scrollActivityToBottom])

  useEffect(() => {
    setGoalExpanded(false)
    setLightboxIndex(null)
  }, [run.id, goalText])

  useEffect(() => {
    const el = goalTextRef.current
    if (!el || !goalText) {
      setGoalOverflows(false)
      return
    }
    const checkOverflow = () => {
      const lineHeight = parseFloat(window.getComputedStyle(el).lineHeight) || 20
      const overflows = !goalExpanded
        ? el.scrollHeight > el.clientHeight + 1
        : el.scrollHeight > lineHeight + 2
      setGoalOverflows(overflows)
    }
    checkOverflow()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(checkOverflow)
    ro.observe(el)
    return () => ro.disconnect()
  }, [goalText, goalExpanded])

  return (
    <div className="animate-enter space-y-5">
      {/* Header + Seamless 6-Column Metric Ribbon (uses <section> so @media print keeps it visible) */}
      <section
        aria-label="Run overview"
        className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
      >
        <div className="px-5 py-4 sm:px-6 sm:py-5 flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div className="space-y-1 min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-[var(--text-muted)]">
              <span className="font-mono font-medium">#run-{run.runNumber}</span>
              {run.websiteName && (
                <>
                  <span className="text-[var(--text-muted)]/60">·</span>
                  <span>{run.websiteName}</span>
                </>
              )}
              <span className="text-[var(--text-muted)]/60">·</span>
              <span className="font-mono">{fallbackPath}</span>
            </div>

            <h1 className="text-[19px] sm:text-[21px] font-semibold text-[var(--text)] tracking-tight leading-snug">
              Run #{run.runNumber} — {run.taskTitle || run.taskId}
            </h1>

            {goalText && (
              <div className="max-w-3xl">
                <p
                  ref={goalTextRef}
                  className={cn(
                    'text-[13px] text-[var(--text-muted)] leading-relaxed break-words',
                    !goalExpanded && 'line-clamp-1'
                  )}
                >
                  {goalText}
                </p>
                {(goalOverflows || goalExpanded) && (
                  <button
                    type="button"
                    aria-expanded={goalExpanded}
                    onClick={() => setGoalExpanded((prev) => !prev)}
                    className="mt-0.5 inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--text)] hover:text-[var(--primary)] cursor-pointer no-print"
                  >
                    <span>{goalExpanded ? 'Show less' : 'Show more'}</span>
                    <ChevronDown
                      className={cn(
                        'h-3 w-3 transition-transform',
                        goalExpanded && 'rotate-180'
                      )}
                    />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0 no-print">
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

        {/* Seamless 6-Column Hairline Metric Ribbon */}
        <div className="border-t border-[var(--border)] grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-px bg-[var(--border)] tabular-nums">
          {/* 1. Checks */}
          <div className="bg-[var(--surface)] px-5 py-3 space-y-0.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">Checks</div>
            {isDraftingScope ? (
              <Skeleton className="h-5 w-12 mt-0.5" />
            ) : (
              <div className="flex items-center gap-1.5">
                {checklistItems.length > 0 &&
                  chkPassed === checklistItems.length &&
                  chkOnlyFailed === 0 && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
                  )}
                <span className="font-mono text-[15px] font-semibold text-[var(--text)]">
                  {checklistItems.length > 0
                    ? `${chkPassed}/${checklistItems.length}`
                    : `${passedCount}/${blockSteps.length}`}
                </span>
              </div>
            )}
          </div>

          {/* 2. Failed (neutral carbon-muted when 0; rose only when > 0) */}
          <div className="bg-[var(--surface)] px-5 py-3 space-y-0.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">Failed</div>
            {isDraftingScope ? (
              <Skeleton className="h-5 w-8 mt-0.5" />
            ) : (
              <div
                className={cn(
                  'font-mono text-[15px] font-semibold',
                  failedMetricCount > 0
                    ? 'text-rose-700 dark:text-rose-400'
                    : 'text-[var(--text-muted)]'
                )}
              >
                {failedMetricCount}
              </div>
            )}
          </div>

          {/* 3. Blocked (tiny amber dot when > 0; neutral carbon-muted when 0) */}
          <div className="bg-[var(--surface)] px-5 py-3 space-y-0.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">Blocked</div>
            {isDraftingScope ? (
              <Skeleton className="h-5 w-8 mt-0.5" />
            ) : (
              <div className="flex items-center gap-1.5">
                {blockedMetricCount > 0 && (
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500 shrink-0" />
                )}
                <span
                  className={cn(
                    'font-mono text-[15px] font-semibold',
                    blockedMetricCount > 0 ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'
                  )}
                >
                  {blockedMetricCount}
                </span>
                {chkSkipped > 0 && (
                  <span className="text-[11px] text-[var(--text-muted)] truncate">
                    · {chkSkipped} skipped
                  </span>
                )}
              </div>
            )}
          </div>

          {/* 4. Steps */}
          <div className="bg-[var(--surface)] px-5 py-3 space-y-0.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">Steps</div>
            {isDraftingScope ? (
              <Skeleton className="h-5 w-10 mt-0.5" />
            ) : (
              <div className="font-mono text-[15px] font-semibold text-[var(--text)]">
                {reportModel.stats.executedStepsCount}
              </div>
            )}
          </div>

          {/* 5. Issues */}
          <div className="bg-[var(--surface)] px-5 py-3 space-y-0.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">Issues</div>
            <div className="flex items-center gap-1.5">
              {reportModel.stats.actionableIssueCount > 0 && (
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full shrink-0',
                    reportModel.stats.issuesBySeverity.critical > 0
                      ? 'bg-rose-600 dark:bg-rose-500'
                      : 'bg-amber-500'
                  )}
                />
              )}
              <span
                className={cn(
                  'font-mono text-[15px] font-semibold',
                  reportModel.stats.actionableIssueCount > 0
                    ? 'text-[var(--text)]'
                    : 'text-[var(--text-muted)]'
                )}
              >
                {reportModel.stats.actionableIssueCount}
              </span>
            </div>
          </div>

          {/* 6. Duration (shows live Budget while running) */}
          <div className="bg-[var(--surface)] px-5 py-3 space-y-0.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              {isLive && hasLiveBudget ? 'Budget' : 'Duration'}
            </div>
            <div className="font-mono text-[15px] font-semibold text-[var(--text)]">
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
        </div>
      </section>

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

      {/* Live Stream + Live AI Activity (Above Tabs while Running) */}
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
                  <div
                    ref={frameContainerRef}
                    className="relative inline-block max-w-full overflow-hidden rounded-lg border border-[var(--border)] bg-white"
                  >
                    <img
                      ref={frameImgRef}
                      src={liveFrame}
                      alt="Live browser frame"
                      onLoad={updateFrameRect}
                      className="block max-w-full max-h-[460px] w-auto h-auto object-contain select-none"
                    />
                    <div
                      className="pointer-events-none absolute overflow-hidden"
                      style={
                        frameRect
                          ? {
                              left: `${frameRect.left}px`,
                              top: `${frameRect.top}px`,
                              width: `${frameRect.width}px`,
                              height: `${frameRect.height}px`,
                            }
                          : { inset: 0 }
                      }
                    >
                      {isLive &&
                        showLiveStream &&
                        liveFrame &&
                        visiblePointer &&
                        (() => {
                          const x = visiblePointer.xPct
                          const y = visiblePointer.yPct
                          const verb =
                            visiblePointer.kind === 'click'
                              ? 'Click'
                              : visiblePointer.kind === 'fill'
                                ? 'Fill'
                                : 'Select'
                          const cleanLbl = visiblePointer.label
                            ? redactSensitiveText(visiblePointer.label).trim()
                            : ''
                          const pillText = cleanLbl ? `${verb} "${cleanLbl}"` : verb
                          const ringColor =
                            visiblePointer.kind === 'fill'
                              ? 'border-emerald-400 bg-emerald-500/25'
                              : visiblePointer.kind === 'select'
                                ? 'border-sky-400 bg-sky-500/25'
                                : 'border-indigo-400 bg-indigo-500/25'
                          const dotColor =
                            visiblePointer.kind === 'fill'
                              ? 'bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.85)]'
                              : visiblePointer.kind === 'select'
                                ? 'bg-sky-500 shadow-[0_0_10px_rgba(14,165,233,0.85)]'
                                : 'bg-indigo-500 shadow-[0_0_10px_rgba(99,102,241,0.9)]'
                          const pillPosY = y < 15 ? 'top-4' : 'bottom-4'
                          const pillPosX =
                            x < 20
                              ? 'left-0 translate-x-0'
                              : x > 80
                                ? 'right-0 translate-x-0'
                                : 'left-1/2 -translate-x-1/2'
                          const isRingExpanded = visiblePointer.stage !== 'init'
                          const isFadingOut = visiblePointer.stage === 'fade'

                          return (
                            <div
                              key={visiblePointer.seq}
                              style={{
                                left: `${x}%`,
                                top: `${y}%`,
                                transitionProperty: 'opacity',
                                transitionDuration: '220ms',
                                transitionTimingFunction: 'ease-out',
                              }}
                              className={cn(
                                'pointer-events-none absolute -translate-x-1/2 -translate-y-1/2',
                                isFadingOut ? 'opacity-0' : 'opacity-100'
                              )}
                            >
                              <span
                                style={{
                                  transform: isRingExpanded
                                    ? 'translate(-50%, -50%) scale(2.1)'
                                    : 'translate(-50%, -50%) scale(0.35)',
                                  opacity: isRingExpanded ? 0 : 0.95,
                                  transitionProperty: 'transform, opacity',
                                  transitionDuration: '580ms',
                                  transitionTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)',
                                }}
                                className={cn(
                                  'pointer-events-none absolute left-1/2 top-1/2 h-8 w-8 rounded-full border-2',
                                  ringColor
                                )}
                              />
                              <span
                                className={cn(
                                  'pointer-events-none absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border',
                                  ringColor
                                )}
                              />
                              <span
                                className={cn(
                                  'pointer-events-none relative block h-2.5 w-2.5 rounded-full ring-2 ring-white',
                                  dotColor
                                )}
                              />
                              <span
                                className={cn(
                                  'pointer-events-none absolute whitespace-nowrap max-w-[190px] truncate rounded-full border border-white/25 bg-neutral-950/85 px-2 py-0.5 text-[10.5px] font-medium text-white shadow-md backdrop-blur-sm',
                                  pillPosY,
                                  pillPosX
                                )}
                              >
                                {pillText}
                              </span>
                            </div>
                          )
                        })()}
                    </div>
                  </div>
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

          {/* Right: Live AI Activity */}
          <div className="lg:col-span-4 relative h-[460px] lg:h-auto lg:min-h-[380px]">
            <div className="lg:absolute lg:inset-0 h-full rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden flex flex-col min-h-0">
              <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                  <span className="text-[13.5px] font-semibold text-[var(--text)] truncate">
                    Live AI Activity
                  </span>
                </div>
                <span className="text-[11.5px] mono-data text-[var(--text-muted)] tabular-nums shrink-0">
                  {liveActivitySteps.length > 0
                    ? `${liveActivitySteps.length} ${liveActivitySteps.length === 1 ? 'step' : 'steps'}`
                    : 'Waiting...'}
                </span>
              </div>

              <div className="relative flex-1 min-h-0 flex flex-col">
                <div
                  ref={activityScrollRef}
                  onScroll={handleActivityScroll}
                  className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3 space-y-3 pr-2"
                >
                  {liveActivitySteps.length === 0 ? (
                    <div className="space-y-3">
                      <div className="rounded-lg border border-[var(--border)] bg-indigo-500/[0.04] px-3.5 py-2.5 flex items-center gap-2 text-[12px] text-[var(--text-muted)]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500 shrink-0" />
                        <span>
                          {isDraftingScope
                            ? 'Analyzing live page and drafting test plan...'
                            : 'Observing page and planning next step...'}
                        </span>
                      </div>
                      {[0, 1, 2].map((idx) => (
                        <div
                          key={idx}
                          className="rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/25 p-3 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <Skeleton className="h-3.5 w-16" />
                            <Skeleton className="h-4 w-14 rounded-full" />
                          </div>
                          <Skeleton className={cn('h-3', idx % 2 === 0 ? 'w-11/12' : 'w-4/5')} />
                          <Skeleton className="h-3 w-3/5" />
                        </div>
                      ))}
                    </div>
                  ) : (
                    liveActivitySteps.map((entry) => {
                      const isThinking = entry.status === 'thinking'
                      const isPassed = entry.status === 'passed'
                      const isFailed = entry.status === 'failed'
                      const badgeCls = isThinking
                        ? 'border-indigo-500/30 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400'
                        : isPassed
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                          : isFailed
                            ? 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                            : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)]'
                      const badgeLabel = isThinking
                        ? 'Thinking'
                        : isPassed
                          ? 'Passed'
                          : isFailed
                            ? 'Failed'
                            : 'Skipped'

                      return (
                        <div
                          key={entry.key}
                          className={cn(
                            'rounded-lg border p-3 space-y-2 transition-colors',
                            isThinking
                              ? 'border-indigo-500/40 bg-indigo-500/[0.05]'
                              : 'border-[var(--border)] bg-[var(--surface-elevated)]/25'
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[11.5px] font-semibold mono-data text-[var(--text)] shrink-0">
                                Step {entry.stepNumber}
                              </span>
                              {entry.checklistTitle && (
                                <span className="text-[11px] text-[var(--text-muted)] truncate">
                                  · {entry.checklistTitle}
                                </span>
                              )}
                            </div>
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-medium shrink-0',
                                badgeCls
                              )}
                            >
                              {isThinking ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : isPassed ? (
                                <CheckCircle2 className="h-3 w-3" />
                              ) : isFailed ? (
                                <XCircle className="h-3 w-3" />
                              ) : (
                                <Clock className="h-3 w-3" />
                              )}
                              {badgeLabel}
                            </span>
                          </div>

                          <TypewriterBullets
                            bullets={entry.bullets}
                            instant={entry.instant}
                            status={entry.status}
                            onProgress={() => {
                              if (!userScrolledUp) scrollActivityToBottom(false)
                            }}
                          />
                        </div>
                      )
                    })
                  )}
                </div>

                {userScrolledUp && (
                  <button
                    type="button"
                    onClick={() => {
                      setUserScrolledUp(false)
                      scrollActivityToBottom(true)
                    }}
                    className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)]/95 px-2.5 py-1 text-[11px] font-semibold text-[var(--text)] shadow-md backdrop-blur-sm hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                  >
                    <ChevronDown className="h-3 w-3" />
                    Latest
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Clean Underline Tab Bar */}
      <nav
        aria-label="Run detail sections"
        className="no-print flex items-center justify-between gap-4 border-b border-[var(--border)]"
      >
        <div className="flex items-center gap-5 sm:gap-6 overflow-x-auto overflow-y-hidden whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {(
            [
              { id: 'summary' as const, label: 'Summary' },
              {
                id: 'tested' as const,
                label: 'What was tested',
                count: isDraftingScope ? undefined : String(reportModel.tested.length),
              },
              ...(valTotal > 0
                ? [
                    {
                      id: 'validations' as const,
                      label: 'Validations',
                      count: `${valPassed}/${valTotal}`,
                    },
                  ]
                : []),
              {
                id: 'issues' as const,
                label: 'Issues',
                count: String(reportModel.issues.length),
              },
              {
                id: 'activity' as const,
                label: 'Activity',
                count: String(reportModel.stats.executedStepsCount),
              },
              { id: 'siteInfo' as const, label: 'Site Info' },
              ...(fullVideoUrl ? [{ id: 'video' as const, label: 'Video' }] : []),
            ] satisfies Array<{ id: ReportTab; label: string; count?: string }>
          ).map((t) => {
            const isActive = activeTab === t.id
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setExpandedItemId(null)
                  setShowOtherObservations(false)
                  setActiveTab(t.id)
                }}
                className={cn(
                  'pb-2.5 -mb-px text-[13px] border-b-2 transition-colors shrink-0 cursor-pointer inline-flex items-center gap-1.5',
                  isActive
                    ? 'border-[var(--text)] text-[var(--text)] font-semibold'
                    : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
                )}
              >
                <span>{t.label}</span>
                {t.count !== undefined && (
                  <span
                    className={cn(
                      'font-mono text-[11.5px] tabular-nums',
                      isActive ? 'text-[var(--text)]/80' : 'text-[var(--text-muted)]'
                    )}
                  >
                    ({t.count})
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <Link
          href={variant === 'report' ? '/reports' : `/tasks/${run.taskId}`}
          className="pb-2.5 text-[12.5px] font-medium text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1 shrink-0 transition-colors"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">
            {variant === 'report' ? 'Back to Reports' : 'Back to Task'}
          </span>
        </Link>
      </nav>

      {/* Setup / Configuration Error Notice */}
      {configErrors.length > 0 && (
        <div className="rounded-xl border border-[var(--border)] border-l-[3px] border-l-amber-500 bg-[var(--surface)] p-4 space-y-1">
          <p className="text-[12.5px] font-semibold text-amber-700 dark:text-amber-400">
            Setup / Configuration Issue (Not a Target Website Error)
          </p>
          {configErrors.map((ce: any) => (
            <p key={ce.id} className="text-[12px] text-[var(--text-muted)]">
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
              <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6 space-y-2.5">
                <div className="inline-flex items-center gap-2 text-[12px] font-medium text-[var(--text-muted)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>{run.status === 'queued' ? 'Waiting to start' : 'Run in progress'}</span>
                </div>
                <h2 className="text-[18px] font-semibold tracking-tight text-[var(--text)]">
                  {run.status === 'queued' ? 'Your run is queued' : 'Your run is underway'}
                </h2>
                <p className="max-w-3xl text-[13.5px] leading-relaxed text-[var(--text-muted)]">
                  {`The run is testing “${run.goal || run.taskTitle}”. The outcome report will appear here as soon as execution completes.`}
                </p>
              </section>
            ) : (
              <>
                {/* 1. Executive Verdict Card */}
                <VerdictBanner
                  verdict={reportModel.verdict}
                  label={reportModel.verdictLabel}
                  headline={reportModel.verdictHeadline}
                  summary={reportModel.verdictSummary}
                  websiteName={run.websiteName}
                  nextStep={overviewNextStep}
                />

                {/* 2. Unified 2-Column Run Highlights Grid */}
                <div
                  className={cn(
                    'grid grid-cols-1 gap-4',
                    valTotal > 0 || reportModel.stats.pagesVisitedCount > 0
                      ? 'md:grid-cols-2'
                      : 'md:grid-cols-1'
                  )}
                >
                  {/* Left: Issue Activity */}
                  <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col justify-between gap-3">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-[13px] font-semibold text-[var(--text)]">
                          Issue Activity
                        </h3>
                        <button
                          type="button"
                          onClick={() => setActiveTab('issues')}
                          className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] cursor-pointer"
                        >
                          View Issues →
                        </button>
                      </div>

                      <div className="flex items-start gap-2 text-[13px]">
                        <span
                          className={cn(
                            'mt-[7px] h-1.5 w-1.5 rounded-full shrink-0',
                            (reportModel.issueDelta?.regressedCount ?? 0) > 0 ||
                              reportModel.stats.issuesBySeverity.critical > 0
                              ? 'bg-rose-600 dark:bg-rose-500'
                              : (reportModel.issueDelta?.newCount ?? 0) > 0 ||
                                  (reportModel.issueDelta?.recurringCount ?? 0) > 0 ||
                                  reportModel.stats.actionableIssueCount > 0
                                ? 'bg-amber-500'
                                : (reportModel.issueDelta?.fixedCount ?? 0) > 0
                                  ? 'bg-emerald-500'
                                  : 'bg-[var(--text-muted)]'
                          )}
                        />
                        <div className="min-w-0">
                          {issueDeltaSegments.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
                              {issueDeltaSegments.map((seg, idx) => (
                                <React.Fragment key={seg.key}>
                                  {idx > 0 && (
                                    <span className="text-[var(--text-muted)]/60">·</span>
                                  )}
                                  <span className={seg.toneCls}>
                                    {seg.key === 'fixed'
                                      ? `${reportModel.issueDelta?.fixedCount} fixed in this run`
                                      : seg.label}
                                  </span>
                                </React.Fragment>
                              ))}
                            </div>
                          ) : reportModel.stats.actionableIssueCount > 0 ? (
                            <span className="text-[var(--text)] font-medium tabular-nums">
                              {reportModel.stats.actionableIssueCount}{' '}
                              {reportModel.stats.actionableIssueCount === 1 ? 'issue' : 'issues'}{' '}
                              detected
                            </span>
                          ) : (
                            <span className="text-[var(--text-muted)]">
                              No tracked issues in this run
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <p className="text-[12px] text-[var(--text-muted)]">
                      {reportModel.stats.actionableIssueCount > 0
                        ? `${reportModel.stats.actionableIssueCount} active ${
                            reportModel.stats.actionableIssueCount === 1 ? 'issue' : 'issues'
                          } in this run${
                            otherObservationsCount > 0
                              ? ` · ${otherObservationsCount} other ${
                                  otherObservationsCount === 1 ? 'observation' : 'observations'
                                }`
                              : ''
                          }`
                        : otherObservationsCount > 0
                          ? `No active bugs · ${otherObservationsCount} minor ${
                              otherObservationsCount === 1 ? 'observation' : 'observations'
                            }`
                          : 'No critical or major issues recorded.'}
                    </p>
                  </section>

                  {/* Right: Form Validation (or Run Coverage when no validations ran) */}
                  {valTotal > 0 ? (
                    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col justify-between gap-3">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-[13px] font-semibold text-[var(--text)]">
                            Form Validation
                          </h3>
                          <button
                            type="button"
                            onClick={() => setActiveTab('validations')}
                            className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] cursor-pointer"
                          >
                            View Validations →
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] tabular-nums">
                          <span
                            className={cn(
                              'h-1.5 w-1.5 rounded-full shrink-0',
                              valFailed > 0
                                ? 'bg-rose-600 dark:bg-rose-500'
                                : 'bg-emerald-500'
                            )}
                          />
                          <span className="font-medium text-[var(--text)]">
                            {valPassed} of {valTotal} checks passed
                          </span>
                          <span className="text-[var(--text-muted)]/60">·</span>
                          <span
                            className={cn(
                              'font-mono text-[12px]',
                              valFailed > 0
                                ? 'text-rose-700 dark:text-rose-400 font-medium'
                                : 'text-[var(--text-muted)]'
                            )}
                          >
                            {valFailed} failed
                          </span>
                        </div>

                        {valFormNames && (
                          <p className="text-[12px] text-[var(--text-muted)] truncate">
                            {valFormNames}
                          </p>
                        )}

                        <div className="h-[3px] w-full rounded-full overflow-hidden bg-[var(--track-bg)] flex">
                          {valPassed > 0 && (
                            <div
                              className="h-full bg-emerald-500"
                              style={{ width: `${Math.round((valPassed / valTotal) * 100)}%` }}
                            />
                          )}
                          {valFailed > 0 && (
                            <div
                              className="h-full bg-rose-500"
                              style={{ width: `${100 - Math.round((valPassed / valTotal) * 100)}%` }}
                            />
                          )}
                        </div>
                      </div>

                      {firstValidationFailureSummary ? (
                        <p className="text-[12px] text-rose-700 dark:text-rose-400 line-clamp-1">
                          {firstValidationFailureSummary}
                        </p>
                      ) : (
                        <p className="text-[12px] text-[var(--text-muted)]">
                          All tested form validation rules blocked invalid inputs cleanly.
                        </p>
                      )}
                    </section>
                  ) : reportModel.stats.pagesVisitedCount > 0 ? (
                    <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 flex flex-col justify-between gap-3">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-[13px] font-semibold text-[var(--text)]">Coverage</h3>
                          <button
                            type="button"
                            onClick={() => setActiveTab('activity')}
                            className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] cursor-pointer"
                          >
                            View Activity →
                          </button>
                        </div>

                        <div className="text-[13px] font-medium text-[var(--text)] tabular-nums">
                          {reportModel.stats.pagesVisitedCount}{' '}
                          {reportModel.stats.pagesVisitedCount === 1 ? 'page' : 'pages'} visited ·{' '}
                          {reportModel.stats.executedStepsCount}{' '}
                          {reportModel.stats.executedStepsCount === 1 ? 'step' : 'steps'}
                        </div>
                      </div>

                      <p
                        className="font-mono text-[12px] text-[var(--text-muted)] truncate"
                        title={reportModel.stats.pagesVisited.join(', ')}
                      >
                        {reportModel.stats.pagesVisited.slice(0, 3).join(', ')}
                        {reportModel.stats.pagesVisited.length > 3
                          ? ` +${reportModel.stats.pagesVisited.length - 3}`
                          : ''}
                      </p>
                    </section>
                  ) : null}
                </div>

                {/* 3. What We Tested Card */}
                {reportModel.tested.length > 0 && (
                  <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
                      <h3 className="text-[13px] font-semibold text-[var(--text)]">
                        What we tested
                      </h3>
                      <button
                        type="button"
                        onClick={() => {
                          setExpandedItemId(null)
                          setActiveTab('tested')
                        }}
                        className="text-[12px] font-medium text-[var(--text)] hover:text-[var(--primary)] cursor-pointer"
                      >
                        See all checks →
                      </button>
                    </div>
                    <div className="divide-y divide-[var(--border)]/70">
                      {reportModel.tested.map((tc) => {
                        const dotCls =
                          tc.status === 'passed'
                            ? 'bg-emerald-500'
                            : tc.status === 'failed'
                              ? 'bg-rose-600 dark:bg-rose-500'
                              : tc.status === 'blocked'
                                ? 'bg-amber-500'
                                : 'bg-[var(--text-muted)]'
                        const statusText =
                          tc.status === 'passed'
                            ? 'Passed'
                            : tc.status === 'failed'
                              ? 'Failed'
                              : tc.status === 'blocked'
                                ? 'Blocked'
                                : tc.status === 'skipped'
                                  ? 'Skipped'
                                  : 'Pending'
                        const statusTextCls =
                          tc.status === 'failed'
                            ? 'text-rose-700 dark:text-rose-400'
                            : tc.status === 'blocked'
                              ? 'text-amber-700 dark:text-amber-400'
                              : tc.status === 'passed'
                                ? 'text-[var(--text)]'
                                : 'text-[var(--text-muted)]'
                        const showNote = tc.status !== 'passed' && Boolean(tc.plainResult)

                        return (
                          <button
                            key={tc.id}
                            type="button"
                            onClick={() => {
                              setExpandedItemId(tc.id)
                              setActiveTab('tested')
                            }}
                            className="w-full px-5 py-3 flex items-start justify-between gap-4 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-[13.5px] font-medium text-[var(--text)] break-words leading-snug">
                                {tc.title}
                              </div>
                              {showNote && (
                                <div className="mt-0.5 text-[12px] text-[var(--text-muted)] line-clamp-1">
                                  {tc.plainResult}
                                </div>
                              )}
                            </div>

                            <span
                              className={cn(
                                'inline-flex items-center gap-1.5 text-[12px] font-medium shrink-0 mt-0.5',
                                statusTextCls
                              )}
                            >
                              <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotCls)} />
                              <span>{statusText}</span>
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </section>
                )}

                {/* 4. Resolved in This Run (renders strictly when fixedIssues is non-empty) */}
                <FixedIssuesCard issueDelta={reportModel.issueDelta} />

                {/* 5. AI Usage & Credits (collapsed accordion by default) */}
                <RunUsageCard usage={runUsage} />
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
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" />
                    <span>Analyzing the live page and drafting test checks...</span>
                  </div>
                  <Skeleton className="h-4 w-16" />
                </div>
                {[0, 1, 2].map((idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-4 space-y-2.5"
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
                onViewIssues={() => setActiveTab('issues')}
                onOpenScreenshot={(logId) => openScreenshotByLogId(logId)}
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
              onOpenScreenshot={(logId) => openScreenshotByLogId(logId)}
            />
          </div>
        )}

        {/* ==================== TAB: ISSUES ==================== */}
        {activeTab === 'issues' && (
          <div className="space-y-4">
            {/* Top Bar: segmented category filter left, quiet plain-text delta right */}
            {(reportModel.issues.length > 0 || hasIssueDeltaChanges(reportModel.issueDelta)) && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                {reportModel.issues.length > 0 ? (
                  <div className="inline-flex flex-wrap items-center bg-[var(--surface-elevated)] border border-[var(--border)] rounded-lg p-0.5">
                    <button
                      type="button"
                      onClick={() => setBugCategoryFilter('all')}
                      className={cn(
                        'px-2.5 py-1 rounded-md text-[12px] transition-colors cursor-pointer inline-flex items-center gap-1.5',
                        effectiveBugCategory === 'all'
                          ? 'bg-[var(--surface)] dark:bg-[#2A2A2A] text-[var(--text)] font-medium shadow-sm'
                          : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                      )}
                    >
                      <span>All</span>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                        {reportModel.issues.length}
                      </span>
                    </button>
                    {presentBugCategories.map((cat) => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setBugCategoryFilter(cat)}
                        className={cn(
                          'px-2.5 py-1 rounded-md text-[12px] transition-colors cursor-pointer inline-flex items-center gap-1.5',
                          effectiveBugCategory === cat
                            ? 'bg-[var(--surface)] dark:bg-[#2A2A2A] text-[var(--text)] font-medium shadow-sm'
                            : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                        )}
                      >
                        <span>{BUG_CATEGORY_LABELS[cat]}</span>
                        <span className="font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                          {bugCategoryCounts[cat]}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div />
                )}

                <IssueDeltaPills issueDelta={reportModel.issueDelta} />
              </div>
            )}

            {/* Section 1: Active Issues inside one hairline-divided surface card */}
            {reportModel.issues.length === 0 ? (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-[13px] text-[var(--text-muted)]">
                No critical or major issues were detected in this run.
              </div>
            ) : (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 overflow-hidden">
                {filteredIssues.map((iss) => (
                  <IssueCard
                    key={iss.key}
                    embedded
                    issue={iss}
                    onViewStep={(logId) => jumpToActivityStep(logId)}
                    onOpenScreenshot={(target) =>
                      openScreenshotByLogId(target.jumpLogId, target.screenshotUrl)
                    }
                    onCreateTaskFromIssue={handleCreateTaskFromIssue}
                    creatingTask={Boolean(
                      iss.trackedIssueId && creatingTaskIssueId === iss.trackedIssueId
                    )}
                  />
                ))}
              </div>
            )}

            {/* Section 2: Fixed in this run (visually separated below active issues) */}
            <FixedIssuesCard issueDelta={reportModel.issueDelta} />

            {/* Section 3: Other observations (collapsed disclosure for minor + info findings) */}
            {otherObservationsCount > 0 && (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                <button
                  type="button"
                  aria-expanded={showOtherObservations}
                  onClick={() => setShowOtherObservations((prev) => !prev)}
                  className="w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                >
                  <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-[var(--text)]">
                    {showOtherObservations ? (
                      <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-[var(--text-muted)]" />
                    )}
                    <span>
                      Other observations{' '}
                      <span className="font-mono font-normal text-[var(--text-muted)]">
                        ({otherObservationsCount})
                      </span>
                    </span>
                    <span className="text-[12px] font-normal text-[var(--text-muted)]">
                      · minor notices &amp; accessibility suggestions
                    </span>
                  </div>
                </button>

                {showOtherObservations && (
                  <div className="border-t border-[var(--border)] p-4 space-y-3 bg-[var(--surface-elevated)]/40">
                    {reportModel.otherObservations.length > 0 && (
                      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]/70 overflow-hidden">
                        {reportModel.otherObservations.map((obsItem) => (
                          <IssueCard
                            key={obsItem.key}
                            embedded
                            issue={obsItem}
                            onViewStep={(logId) => jumpToActivityStep(logId)}
                            onOpenScreenshot={(target) =>
                              openScreenshotByLogId(target.jumpLogId, target.screenshotUrl)
                            }
                            onCreateTaskFromIssue={handleCreateTaskFromIssue}
                            creatingTask={Boolean(
                              obsItem.trackedIssueId &&
                                creatingTaskIssueId === obsItem.trackedIssueId
                            )}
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
            onOpenScreenshot={(logId) => openScreenshotByLogId(logId)}
          />
        )}

        {/* ==================== TAB: SITE INFO ==================== */}
        {activeTab === 'siteInfo' && (
          <SiteInfoPanel siteInfo={siteInfo} isLive={isLive} />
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

      {/* Shared Sparse-Screenshot Lightbox */}
      <ScreenshotLightbox
        captures={allCaptures}
        activeIndex={lightboxIndex}
        onChangeIndex={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />

      {/* ==================== PRINT / SAVE AS PDF EXPANDED VIEW ==================== */}
      {!isLive && (
        <div className="hidden print:block space-y-6">
          <VerdictBanner
            verdict={reportModel.verdict}
            label={reportModel.verdictLabel}
            headline={reportModel.verdictHeadline}
            summary={reportModel.verdictSummary}
            websiteName={run.websiteName}
            nextStep={overviewNextStep}
            showPrintButton={false}
          />
          <Scorecard stats={reportModel.stats} issueDelta={reportModel.issueDelta} />
          <FixedIssuesCard issueDelta={reportModel.issueDelta} />
          {valTotal > 0 && (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-[13px] print-avoid-break">
              <span className="font-semibold text-[var(--text)]">Form Validation: </span>
              <span className="text-[var(--text-muted)]">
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
            <div className="rounded-xl border border-[var(--border)] border-l-[3px] border-l-amber-500 bg-[var(--surface)] p-4 space-y-2 print-avoid-break">
              <h3 className="text-[14px] font-semibold text-[var(--text)]">
                Could not be tested ({reportModel.notTested.length})
              </h3>
              <ul className="space-y-1.5 text-[12.5px] text-[var(--text-muted)]">
                {reportModel.notTested.map((nt) => (
                  <li key={nt.id}>
                    <strong className="text-[var(--text)]">{nt.title}:</strong> {nt.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-2 print-avoid-break">
            <h3 className="text-[14px] font-semibold text-[var(--text)]">Recommended next steps</h3>
            <ul className="list-disc pl-5 space-y-1 text-[12.5px] text-[var(--text-muted)]">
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
