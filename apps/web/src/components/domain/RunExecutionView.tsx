'use client'

import React, { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  XCircle,
  Radio,
  Monitor,
  Terminal,
  Sparkles,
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

export type FindingItem = {
  id: string
  stepId?: string | null
  category: string
  severity: string
  title: string
  detail: string
  evidence?: string | null
}

type BugCardView = {
  key: string
  code: string
  category: string
  title: string
  severity: string
  expected: string
  actual: string
  pagePath: string
  stepLabel: string
  suggestedFix: string
  jumpLogId?: string
}

const SEV_RANK: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 }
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

function truncateWordsUi(text: string, max: number): string {
  const norm = text.replace(/\s+/g, ' ').trim()
  if (norm.length <= max) return norm
  const cut = norm.slice(0, Math.max(1, max - 3))
  const lastSpace = cut.lastIndexOf(' ')
  const cleanCut = lastSpace > max * 0.55 ? cut.slice(0, lastSpace) : cut
  return `${cleanCut.replace(/[,;:\-–—([{\s]+$/, '')}...`
}

function dedupeActionableFindings(findings: FindingItem[]): FindingItem[] {
  const nonInfo = findings.filter((f) => f.severity !== 'info')
  const httpCodes = new Set<string>()
  for (const f of nonInfo) {
    const m = f.title.match(/^HTTP\s+(\d{3})\b/i)
    if (m) httpCodes.add(m[1])
  }
  return nonInfo.filter((f) => {
    const blob = `${f.title} ${f.detail || ''}`
    const cm = blob.match(/^Console error:\s*Failed to load resource:.*status of (\d{3})/i)
    if (cm && httpCodes.has(cm[1])) return false
    return true
  })
}
const isFinishedRun = (status: string) => ['passed', 'failed', 'error', 'cancelled'].includes(status)

function extractAutoStepId(log: StepLog): string | null {
  const fromReq = (log as any)?.requestSummary?.autonomousStepId
  if (typeof fromReq === 'string' && fromReq) return fromReq
  const m = (log.action || '').match(/^(step_\d+):/i)
  return m ? m[1] : null
}

function stepNumberFromId(stepId?: string | null): number | null {
  if (!stepId) return null
  const m = stepId.match(/step_0*(\d+)/i)
  return m ? Number(m[1]) : null
}

function cleanStepTitle(raw?: string): string {
  return (raw || '')
    .replace(/^step_\d+:\s*/i, '')
    .replace(/\s*\((route_check|content_rule|redirect|heading)(?:,\s*healed)?\)\s*$/i, '')
}

function getStepTitle(log: StepLog): string {
  const action = typeof log.action === 'string' ? log.action : ''
  const requestActions = (log as any)?.requestSummary?.actions
  const actionSummary = Array.isArray(requestActions)
    ? requestActions.filter((item: unknown): item is string => typeof item === 'string').join('; ')
    : ''
  return cleanStepTitle(action || actionSummary || log.checkPerformed) || 'Agent step'
}

function describeExpectation(expect?: { kind?: string; text?: string }): string | null {
  if (!expect?.kind) return null
  const labels: Record<string, string> = {
    url_changes: 'The page URL should change.',
    dialog_opens: 'A dialog should open.',
    dialog_closes: 'The dialog should close.',
    text_appears: `The text "${expect.text || ''}" should appear.`,
    text_disappears: `The text "${expect.text || ''}" should disappear.`,
    rows_change: 'The visible rows should change.',
    state_toggles: 'The control or UI state should update.',
    validation_error: 'A validation message should appear.',
    no_change: 'The page should remain unchanged.',
  }
  return labels[expect.kind] || `Expected result: ${expect.kind.replaceAll('_', ' ')}.`
}

function inferActionKind(log: StepLog): string {
  const s = `${getStepTitle(log)} ${((log as any)?.requestSummary?.actions || []).join(' ')}`
  if (/^opened\b|^navigat|goto|route_check/i.test(s)) return 'Navigate'
  if (/^filled\b|\bfill\b|\btyped\b/i.test(s)) return 'Input'
  if (/^selected\b|\bselect\b/i.test(s)) return 'Select'
  if (/^checked\b|\bunchecked\b/i.test(s)) return 'Toggle'
  if (/^uploaded\b/i.test(s)) return 'Upload'
  if (/^scrolled\b|^pressed\b/i.test(s)) return 'Scroll'
  if (/^clicked\b|\bclick\b/i.test(s)) return 'Click'
  if (/standard\s*checks/i.test(s)) return 'Assert'
  return 'Action'
}

function formatSec(ms?: number | null): string {
  if (!ms || ms <= 0) return '—'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatClockTime(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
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

function formatStepDetailText(text: string): string {
  return text
    .replace(/UI state updated\s*\(DOM state updated\)/gi, 'Page updated')
    .replace(/\bDOM state updated\b/gi, 'Page updated')
}

function formatRiskLabel(risk: string): string {
  const r = risk.toLowerCase()
  if (r === 'mutating') return 'Form Action'
  if (r === 'destructive') return 'Destructive'
  return 'Read-only'
}

function resolveScreenshotUrl(log: StepLog | null): string | null {
  if (!log) return null
  const rawShot = (log as any)?.responseSummary?.screenshot
  if (typeof rawShot !== 'string' || !rawShot) return null
  if (rawShot.startsWith('http://') || rawShot.startsWith('https://')) return rawShot
  const apiBase = getApiBaseUrl().replace(/\/+$/, '')
  if (rawShot.startsWith('/api/v1/screenshots/')) {
    return `${apiBase}${rawShot.replace(/^\/api\/v1/, '')}`
  }
  const parts = rawShot.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0) return null
  const shotRel = parts.length >= 2 ? parts.slice(-2).join('/') : parts[0]
  return `${apiBase}/screenshots/${shotRel.split('/').map(encodeURIComponent).join('/')}`
}

function explainStepFailure(
  log: StepLog,
  stepFindings: FindingItem[]
): { headline: string; explanation: string } {
  const reqSummary = (log as any)?.requestSummary || {}
  const respSummary = (log as any)?.responseSummary || {}
  const actions: string[] = Array.isArray(reqSummary.actions) ? reqSummary.actions : []
  const blocked: string[] = Array.isArray(reqSummary.blockedReasons) ? reqSummary.blockedReasons : []
  const rawErr = log.errorMessage || (log as any).error || respSummary.detail || ''
  const actionBlob = `${log.action || ''} ${actions.join(' ')}`

  const disabledMatch = actionBlob.match(/Click "([^"]+)" skipped \(disabled\)/i)
  if (disabledMatch) {
    const btn = disabledMatch[1]
    const pageMsgs = stepFindings
      .filter((f) => f.severity !== 'info')
      .map((f) => f.detail || f.title)
    return {
      headline: `"${btn}" button was disabled`,
      explanation: pageMsgs.length
        ? `"${btn}" remained disabled — page displayed: ${pageMsgs.join(' · ')}`
        : `The "${btn}" button was disabled on the page (unresolved required fields or validation error).`,
    }
  }

  if (blocked.length > 0) {
    return {
      headline: 'Action skipped (no change on previous attempts)',
      explanation: blocked.join('; '),
    }
  }

  return {
    headline:
      (log as any).failureSource === 'config_or_tool'
        ? 'Setup / Configuration Issue'
        : 'Step verification failed',
    explanation: rawErr || 'Expected outcome was not confirmed after executing this step.',
  }
}

function buildBugCardData(
  f: FindingItem,
  idx: number,
  stepByAutoId: Map<string, StepLog>,
  stepNumberByLogId: Map<string, number>,
  fallbackPath: string
): BugCardView {
  const code = `B${idx + 1}`
  const matchedLog = f.stepId ? stepByAutoId.get(f.stepId) : undefined
  const stepNum = matchedLog ? stepNumberByLogId.get(matchedLog.id) : stepNumberFromId(f.stepId)
  const reqSummary = (matchedLog as any)?.requestSummary
  const rawPage = reqSummary?.postUrl || reqSummary?.preUrl || fallbackPath
  let pagePath = fallbackPath
  try {
    pagePath = rawPage.startsWith('http') ? new URL(rawPage).pathname : rawPage
  } catch {
    pagePath = rawPage
  }
  const stepLabel =
    stepNum !== null && stepNum !== undefined
      ? `Step ${stepNum}`
      : f.stepId === 'init'
        ? 'Initial Load'
        : f.stepId || 'During run'

  if (f.title.startsWith('Console error:')) {
    const actual = f.detail || f.title.replace(/^Console error:\s*/i, '')
    return {
      key: f.id,
      code,
      category: f.category || 'console_network',
      title: `JavaScript error in browser console (${truncateWordsUi(actual, 75)})`,
      severity: f.severity,
      expected: 'No uncaught JavaScript errors when loading or interacting with the page.',
      actual,
      pagePath,
      stepLabel,
      suggestedFix: `Open DevTools Console on ${pagePath} and fix "${truncateWordsUi(actual, 80)}".`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('Page error after action:')) {
    const actual = f.detail || f.title.replace(/^Page error after action:\s*/i, '')
    const actionTried = matchedLog ? getStepTitle(matchedLog) : ''
    return {
      key: f.id,
      code,
      category: f.category || 'form_validation',
      title: `Validation / error blocked progress: "${truncateWordsUi(actual, 65)}"`,
      severity: f.severity,
      expected: 'Required fields accept valid input and advance cleanly without blocking errors.',
      actual: actionTried ? `After "${actionTried}", page displayed "${actual}".` : actual,
      pagePath,
      stepLabel,
      suggestedFix: `Check the field associated with "${actual}" on ${pagePath}.`,
      jumpLogId: matchedLog?.id,
    }
  }

  if (f.title.startsWith('HTTP ')) {
    let reqHint = 'network request'
    try {
      const parsed = f.evidence ? JSON.parse(f.evidence) : null
      if (parsed?.request?.url) reqHint = `${parsed.request.method || 'GET'} ${parsed.request.url}`
    } catch {
      // ignore
    }
    return {
      key: f.id,
      code,
      category: f.category || 'console_network',
      title: f.title,
      severity: f.severity,
      expected: 'Backend API and asset requests succeed with HTTP 2xx.',
      actual: f.detail,
      pagePath,
      stepLabel,
      suggestedFix: `Inspect ${reqHint.slice(0, 70)} in Network tab and server logs.`,
      jumpLogId: matchedLog?.id,
    }
  }

  return {
    key: f.id,
    code,
    category: f.category || 'other',
    title: f.title,
    severity: f.severity,
    expected: 'Control behaves as intended without blocking the user flow.',
    actual: f.detail,
    pagePath,
    stepLabel,
    suggestedFix: `Inspect ${pagePath} at ${stepLabel} and resolve the issue described above.`,
    jumpLogId: matchedLog?.id,
  }
}

interface SavedCredentialNotice {
  websiteId: string
  roleName: string
  username: string
  receivedAt: number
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
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [roleName, setRoleName] = useState('')
  const [saveToWebsite, setSaveToWebsite] = useState(true)
  const [showPassword, setShowPassword] = useState(false)
  const [remainingSec, setRemainingSec] = useState<number>(() =>
    Math.max(0, Math.ceil((new Date(prompt.expiresAt).getTime() - Date.now()) / 1000))
  )

  const latestPromptRef = useRef(prompt)
  latestPromptRef.current = prompt

  useEffect(() => {
    const p = latestPromptRef.current
    const reg = p.purpose === 'registration'
    setCustomMode(reg || p.mode === 'input' || (p.savedCredentials?.length ?? 0) === 0)
    setSelectedCredId(p.savedCredentials?.[0]?.id || '')
    setUsername('')
    setPassword('')
    setRoleName('')
    setSaveToWebsite(!reg)
    setShowPassword(false)
  }, [prompt.requestId])

  useEffect(() => {
    const compute = () =>
      Math.max(0, Math.ceil((new Date(prompt.expiresAt).getTime() - Date.now()) / 1000))
    setRemainingSec(compute())
    const timer = setInterval(() => setRemainingSec(compute()), 1000)
    return () => clearInterval(timer)
  }, [prompt.expiresAt])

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

  function handleCustomSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedUser = username.trim()
    const rawPass = password
    const trimmedRole = roleName.trim()
    if (!trimmedUser || !rawPass || busy) return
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
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-sm overflow-hidden">
      <div className="px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-elevated)]/40 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
          <span className="text-[11px] font-semibold uppercase tracking-wider mono-data text-[var(--text)]">
            {isRegistration ? 'Registration Input' : 'Select Account'}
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
        <p className="text-[12.5px] text-[var(--text-muted)]">
          {isRegistration
            ? 'Enter credentials to register with (saved to Website Config only if signup succeeds), or skip to use dummy details.'
            : prompt.reason}
        </p>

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
                  autoFocus
                  autoComplete="off"
                  disabled={busy}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="user@example.com"
                  className="w-full h-9 px-3 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[12.5px] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--text)]"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11.5px] font-medium text-[var(--text)]">
                  Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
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
                disabled={!username.trim() || !password || busy}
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
  const [remainingSec, setRemainingSec] = useState<number>(() =>
    Math.max(0, Math.ceil((new Date(prompt.expiresAt).getTime() - Date.now()) / 1000))
  )

  useEffect(() => {
    setCode('')
  }, [prompt.requestId])

  useEffect(() => {
    const compute = () =>
      Math.max(0, Math.ceil((new Date(prompt.expiresAt).getTime() - Date.now()) / 1000))
    setRemainingSec(compute())
    const timer = setInterval(() => setRemainingSec(compute()), 1000)
    return () => clearInterval(timer)
  }, [prompt.expiresAt])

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

interface RunExecutionViewProps {
  variant: 'run' | 'report'
  run: Run
  liveFrame?: string | null
  pendingApproval?: {
    approvalId: string
    action?: { type?: string }
    elementLabel: string
    reason: string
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
  const [activeTab, setActiveTab] = useState<'overview' | 'cases' | 'validations' | 'bugs' | 'video'>(() =>
    variant === 'report' || isFinishedRun(run.status) ? 'overview' : 'cases'
  )
  const [caseFilter, setCaseFilter] = useState<'all' | 'failed' | 'blocked' | 'passed'>('all')
  const [bugCategoryFilter, setBugCategoryFilter] = useState<string>('all')
  const [expandedCaseId, setExpandedCaseId] = useState<string | null | undefined>(undefined)
  const [highlightedStepId, setHighlightedStepId] = useState<string | null>(null)
  const [screenshotStepId, setScreenshotStepId] = useState<string | null>(null)
  const [caseSubTab, setCaseSubTab] = useState<'trace' | 'network'>('trace')
  const [expandedBugKeys, setExpandedBugKeys] = useState<Record<string, boolean>>({})
  const [showLiveStream, setShowLiveStream] = useState(true)

  const isLive = run.status === 'running' || run.status === 'queued'
  const overview: RunOverviewSummary | null | undefined = run.overview
  const fallbackPath = run.testScope?.startPath || '/'
  const valSummary = summarizeValidationCoverage(run.stepLogs || [], fallbackPath, run.websiteName)
  const valPassed = valSummary.totalPassed
  const valFailed = valSummary.totalFailed
  const valTotal = valSummary.totalChecks
  const valFormNames = valSummary.groups.map((g) => g.formName).filter(Boolean).join(', ')

  useEffect(() => {
    if (isFinishedRun(run.status)) setActiveTab('overview')
  }, [run.status])

  const sortedFindings: FindingItem[] = [...((run as any).findings || [])].sort(
    (a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9)
  )
  const actionableFindings = dedupeActionableFindings(sortedFindings)
  const actionableFindingIds = new Set(actionableFindings.map((f) => f.id))
  const infoFindings = sortedFindings.filter((f) => f.severity === 'info')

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

  const bugCards: BugCardView[] = actionableFindings.map((f, idx) =>
    buildBugCardData(f, idx, stepByAutoId, stepNumberByLogId, fallbackPath)
  )

  const primaryFailedLog = blockSteps.find((l) => l.status === 'failed') || null
  if (bugCards.length === 0 && primaryFailedLog) {
    const stepNum = stepNumberByLogId.get(primaryFailedLog.id)
    const autoId = extractAutoStepId(primaryFailedLog)
    const rel = autoId ? sortedFindings.filter((f) => f.stepId === autoId) : []
    const diag = explainStepFailure(primaryFailedLog, rel)
    const reqSummary = (primaryFailedLog as any)?.requestSummary
    let pPath = fallbackPath
    try {
      const u = reqSummary?.postUrl || reqSummary?.preUrl || fallbackPath
      pPath = u.startsWith('http') ? new URL(u).pathname : u
    } catch {
      pPath = fallbackPath
    }
    bugCards.push({
      key: primaryFailedLog.id,
      code: 'B1',
      category: 'functional',
      title: diag.headline,
      severity: 'major',
      expected: 'Step completes and advances the flow.',
      actual: diag.explanation,
      pagePath: pPath,
      stepLabel: stepNum ? `Step ${stepNum}` : 'Failed step',
      suggestedFix: `Inspect ${stepNum ? `Step ${stepNum}` : 'the failing step'} details and verify why the target control remained blocked or unchanged.`,
      jumpLogId: primaryFailedLog.id,
    })
  }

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

  type TestCaseGroup = {
    id: string
    code: string
    title: string
    area: string
    risk: string
    status: 'passed' | 'failed' | 'skipped' | 'in_progress' | 'pending'
    rawStatus: string
    note?: string
    steps: StepLog[]
    durationMs: number
    findings: FindingItem[]
    actionableBugCount: number
    screenshots: Array<{ stepId: string; stepNum: number; title: string; url: string; shotUrl: string }>
    failureInfo: { headline: string; explanation: string } | null
    suggestedFix: string | null
  }

  const assignedStepIds = new Set<string>()
  const rawTestCases: Array<{
    id: string
    title: string
    area: string
    risk: string
    status: TestCaseGroup['status']
    rawStatus: string
    note?: string
    steps: StepLog[]
    includeInit?: boolean
  }> = []

  if (checklistItems.length > 0) {
    checklistItems.forEach((item, idx) => {
      const evIds = new Set(item.evidenceStepIds || [])
      const matchedSteps = blockSteps.filter((l) => {
        const aid = extractAutoStepId(l)
        return aid ? evIds.has(aid) : false
      })
      matchedSteps.forEach((l) => assignedStepIds.add(l.id))
      const mappedStatus: TestCaseGroup['status'] =
        item.status === 'passed'
          ? 'passed'
          : item.status === 'failed' || item.status === 'blocked'
            ? 'failed'
            : item.status === 'in_progress'
              ? 'in_progress'
              : item.status === 'skipped'
                ? 'skipped'
                : 'pending'
      rawTestCases.push({
        id: item.id,
        title: item.title,
        area: item.area || 'autonomous',
        risk: item.risk || 'safe',
        status: mappedStatus,
        rawStatus: item.status,
        note: item.note,
        steps: matchedSteps,
        includeInit: idx === 0,
      })
    })
    const unassigned = blockSteps.filter((l) => !assignedStepIds.has(l.id))
    if (unassigned.length > 0) {
      const hasFail = unassigned.some((l) => l.status === 'failed')
      rawTestCases.push({
        id: 'tc-unassigned',
        title: 'Additional Execution Steps',
        area: 'execution',
        risk: 'safe',
        status: hasFail ? 'failed' : 'passed',
        rawStatus: hasFail ? 'failed' : 'passed',
        steps: unassigned,
      })
    }
  } else if (!isDraftingScope) {
    const hasFail = blockSteps.some((l) => l.status === 'failed')
    rawTestCases.push({
      id: 'tc-default',
      title: run.goal || run.taskTitle || 'Test Execution',
      area: 'autonomous',
      risk: 'safe',
      status: isLive ? 'in_progress' : hasFail ? 'failed' : blockSteps.length > 0 ? 'passed' : 'pending',
      rawStatus: run.status,
      steps: blockSteps,
      includeInit: true,
    })
  }

  const testCasesList: TestCaseGroup[] = rawTestCases.map((tc, idx) => {
    const autoIds = new Set(tc.steps.map((s) => extractAutoStepId(s)).filter(Boolean) as string[])
    const matchesCaseStepOnly = (f: FindingItem) => Boolean(f.stepId && autoIds.has(f.stepId))
    const matchesCaseStep = (f: FindingItem) =>
      Boolean((f.stepId && autoIds.has(f.stepId)) || (tc.includeInit && f.stepId === 'init'))
    const tcActionable = actionableFindings.filter(matchesCaseStepOnly)
    const tcFindings = sortedFindings.filter(
      (f) => matchesCaseStep(f) && (f.severity === 'info' || actionableFindingIds.has(f.id))
    )
    const tcShots = tc.steps
      .map((s) => {
        const shotUrl = resolveScreenshotUrl(s)
        if (!shotUrl) return null
        return {
          stepId: s.id,
          stepNum: stepNumberByLogId.get(s.id) || 1,
          title: getStepTitle(s),
          url: (s as any)?.requestSummary?.postUrl || (s as any)?.requestSummary?.preUrl || fallbackPath,
          shotUrl,
        }
      })
      .filter(Boolean) as TestCaseGroup['screenshots']

    const failedStep = tc.steps.find((s) => s.status === 'failed') || null
    const ignoreStaleNotAttempted =
      tc.steps.length > 0 && Boolean(tc.note && /^not attempted before finish$/i.test(tc.note.trim()))
    const failureInfo = failedStep
      ? explainStepFailure(failedStep, tcActionable)
      : tc.status === 'failed' && tc.note && !ignoreStaleNotAttempted
        ? {
            headline: tc.rawStatus === 'blocked' ? 'Test case blocked' : 'Test case failed',
            explanation: tc.note,
          }
        : null

    const matchingBug = bugCards.find((b) =>
      tc.steps.some((s) => s.id === b.jumpLogId)
    )
    const suggestedFix =
      matchingBug?.suggestedFix ||
      (failureInfo ? `Inspect ${fallbackPath} and verify the failing control or validation rule.` : null)

    return {
      ...tc,
      code: `TC-${idx + 1}`,
      durationMs: tc.steps.reduce((sum, s) => sum + (s.durationMs || 0), 0),
      findings: tcFindings,
      actionableBugCount: tcActionable.length,
      screenshots: tcShots,
      failureInfo,
      suggestedFix,
    }
  })

  const hasBlockedFilter = testCasesList.some((tc) => tc.rawStatus === 'blocked')
  const caseFilterOptions: Array<'all' | 'failed' | 'blocked' | 'passed'> = hasBlockedFilter
    ? ['all', 'failed', 'blocked', 'passed']
    : ['all', 'failed', 'passed']

  const filteredCases = testCasesList.filter((tc) => {
    if (caseFilter === 'all') return true
    if (caseFilter === 'blocked') return tc.rawStatus === 'blocked'
    if (caseFilter === 'failed') {
      return tc.rawStatus === 'failed' || (tc.rawStatus === 'blocked' && !hasBlockedFilter)
    }
    return tc.status === 'passed'
  })

  const defaultExpandedCaseId = (
    filteredCases.find((tc) => tc.status === 'failed' || tc.rawStatus === 'blocked') ||
    filteredCases[0]
  )?.id

  const bugCategoryCounts: Record<string, number> = {}
  for (const b of bugCards) {
    const cat = normalizeBugCategory(b.category)
    bugCategoryCounts[cat] = (bugCategoryCounts[cat] || 0) + 1
  }
  const presentBugCategories = (['form_validation', 'functional', 'console_network', 'other'] as const).filter(
    (cat) => (bugCategoryCounts[cat] || 0) > 0
  )
  const effectiveBugCategory =
    bugCategoryFilter === 'all' || (bugCategoryCounts[bugCategoryFilter] || 0) > 0 ? bugCategoryFilter : 'all'
  const filteredBugCards =
    effectiveBugCategory === 'all'
      ? bugCards
      : bugCards.filter((b) => normalizeBugCategory(b.category) === effectiveBugCategory)

  function jumpToStep(logId?: string | null) {
    if (logId) {
      setHighlightedStepId(logId)
      setScreenshotStepId(null)
      const ownerCase = testCasesList.find((tc) => tc.steps.some((s) => s.id === logId))
      if (ownerCase) {
        setExpandedCaseId(ownerCase.id)
      }
    }
    setCaseFilter('all')
    setCaseSubTab('trace')
    setActiveTab('cases')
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

  const statusDotColor =
    run.status === 'passed'
      ? 'bg-emerald-500'
      : run.status === 'running' || run.status === 'queued'
        ? 'bg-sky-500 animate-pulse'
        : 'bg-rose-500'
  const statusLabelColor =
    run.status === 'passed'
      ? 'text-emerald-600 dark:text-emerald-400'
      : run.status === 'running' || run.status === 'queued'
        ? 'text-sky-600 dark:text-sky-400'
        : 'text-rose-600 dark:text-rose-400'
  const statusLabel =
    run.status === 'passed'
      ? 'Passed'
      : run.status === 'running' || run.status === 'queued'
        ? 'Running'
        : run.status === 'cancelled'
          ? 'Cancelled'
          : 'Failed'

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
            <span className={cn('inline-flex items-center gap-1.5 font-semibold', statusLabelColor)}>
              <span className={cn('h-1.5 w-1.5 rounded-full', statusDotColor)} />
              {statusLabel}
            </span>
            <span className="mono-data text-[var(--text-muted)]">#run-{run.runNumber}</span>
            <span className="mono-data text-[var(--text-muted)]">· {fallbackPath}</span>
            {run.websiteName && (
              <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[11px] font-medium text-[var(--text)]">
                {run.websiteName}
              </span>
            )}
            {isLive && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 text-[11px] font-semibold mono-data uppercase">
                <Radio className="h-3 w-3 animate-pulse" /> Live
              </span>
            )}
          </div>
          <h1 className="text-[20px] font-bold text-[var(--text)] tracking-tight">
            Run #{run.runNumber} — {run.taskTitle || run.taskId}
          </h1>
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
                  <div className="text-[var(--text-muted)] text-[11px]">Bugs</div>
                  <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                    {bugCards.length}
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
                  <div className="text-[var(--text-muted)] text-[11px]">Bugs</div>
                  <div className="font-semibold text-[15px] text-[var(--text)] tabular-nums">
                    {bugCards.length}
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

          <div className="flex items-center gap-2">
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
      <div className="flex items-center justify-between border-b border-[var(--border)]">
        <div className="flex items-center gap-6">
          {(
            [
              { id: 'overview', label: 'Overview' },
              {
                id: 'cases',
                label: isDraftingScope ? 'Test Cases' : `Test Cases (${testCasesList.length})`,
              },
              ...(valTotal > 0
                ? [{ id: 'validations' as const, label: `Validations (${valPassed}/${valTotal})` }]
                : []),
              { id: 'bugs', label: `Bugs (${bugCards.length})` },
              ...(fullVideoUrl ? [{ id: 'video' as const, label: 'Video' }] : []),
            ] satisfies Array<{ id: 'overview' | 'cases' | 'validations' | 'bugs' | 'video'; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id)}
              className={cn(
                'pb-2.5 text-[13px] font-medium border-b-2 transition-colors -mb-px cursor-pointer',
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
          className="pb-2.5 text-[12px] text-[var(--text-muted)] hover:text-[var(--text)] inline-flex items-center gap-1"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          {variant === 'report' ? 'Back to Reports' : 'Back to Task'}
        </Link>
      </div>

      {/* Approval Required Banner */}
      {pendingApproval && onApprovalDecision && (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-sm overflow-hidden">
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

      {/* ==================== TAB 1: OVERVIEW ==================== */}
      {activeTab === 'overview' && (
        <div className="space-y-4">
          <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6 space-y-3">
            <div>
              <span
                className={cn(
                  'inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold',
                  isLive
                    ? 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]'
                    : overview?.goalAchieved
                      ? 'border-emerald-700/15 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300'
                      : overview?.verdict === 'cancelled'
                        ? 'border-amber-700/15 bg-amber-50 text-amber-800 dark:bg-amber-950/30 dark:text-amber-300'
                        : 'border-rose-700/15 bg-rose-50 text-rose-800 dark:bg-rose-950/30 dark:text-rose-300'
                )}
              >
                {isLive
                  ? run.status === 'queued' ? 'Waiting to start' : 'Run in progress'
                  : overview?.goalAchieved
                    ? 'Goal Completed'
                    : overview?.verdict === 'cancelled'
                      ? 'Stopped Early'
                      : 'Goal Not Completed'}
              </span>
            </div>
            <h2 className="text-xl font-semibold tracking-tight text-[var(--text)]">
              {isLive
                ? run.status === 'queued' ? 'Your run is queued' : 'Your run is underway'
                : overview?.headline || `Run ${run.status}`}
            </h2>
            <p className="max-w-3xl text-sm leading-6 text-[var(--text-muted)]">
              {isLive
                ? `The run is testing “${run.goal || run.taskTitle}”. The outcome summary will appear here when it finishes.`
                : overview?.plainSummary || `The run ${run.status}. Review the test cases and findings below for execution details.`}
            </p>
          </section>

          {!isLive && testCasesList.length > 0 && (
            <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Test checks
                </span>
                <span className="text-[11.5px] text-[var(--text-muted)]">
                  {testCasesList.filter((tc) => tc.status === 'passed').length} of {testCasesList.length} passed
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {testCasesList.map((tc) => {
                  const pillDot =
                    tc.rawStatus === 'passed' || tc.status === 'passed'
                      ? 'bg-emerald-500'
                      : tc.rawStatus === 'blocked'
                        ? 'bg-amber-500'
                        : tc.rawStatus === 'failed' || tc.status === 'failed'
                          ? 'bg-rose-500'
                          : 'bg-neutral-400'
                  return (
                    <button
                      key={tc.id}
                      type="button"
                      onClick={() => {
                        setExpandedCaseId(tc.id)
                        setCaseFilter('all')
                        setCaseSubTab('trace')
                        setActiveTab('cases')
                      }}
                      className="inline-flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)]/40 hover:bg-[var(--hover-row)] px-3 py-1.5 text-left text-[12px] transition-colors cursor-pointer"
                    >
                      <span className={cn('h-2 w-2 rounded-full shrink-0', pillDot)} />
                      <span className="mono-data text-[11px] text-[var(--text-muted)]">{tc.code}</span>
                      <span className="font-medium text-[var(--text)] truncate max-w-[220px]">
                        {truncateWordsUi(tc.title, 44)}
                      </span>
                      {tc.actionableBugCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full border border-amber-500/30 bg-amber-500/10 text-[10.5px] font-semibold text-amber-700 dark:text-amber-300 shrink-0">
                          {tc.actionableBugCount} {tc.actionableBugCount === 1 ? 'bug' : 'bugs'}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          {!isLive && overview?.goalAchieved === false && overview?.issue && (
            <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6">
              <h3 className="text-sm font-semibold text-[var(--text)]">What went wrong</h3>
              <dl className="mt-4 grid gap-4 sm:grid-cols-3">
                {([
                  ['Why it failed', overview.issue.why],
                  ['Where it happened', overview.issue.where],
                  ['How it happened', overview.issue.how],
                ] as const).map(([label, detail]) => (
                  <div key={label} className="space-y-1.5">
                    <dt className="text-xs font-medium text-[var(--text-muted)]">{label}</dt>
                    <dd className="text-sm leading-5 text-[var(--text)]">{detail}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}

          {!isLive && Boolean(overview?.achieved.length) && (
            <section className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6">
              <h3 className="text-sm font-semibold text-[var(--text)]">What the run achieved</h3>
              <ul className="mt-3 space-y-2">
                {overview?.achieved.map((item, index) => (
                  <li key={`${index}-${item}`} className="flex items-start gap-2.5 text-sm leading-5 text-[var(--text-muted)]">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {!isLive && valTotal > 0 && (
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

          <footer className="flex flex-col gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)]/50 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm leading-5 text-[var(--text-muted)]">
              {isLive
                ? 'You can follow the live execution and inspect each step.'
                : overview?.nextStep || 'Review the test cases and findings for more details.'}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setActiveTab('cases')}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover-row)]"
              >
                View Test Cases
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('bugs')}
                className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--hover-row)]"
              >
                View Bugs ({bugCards.length})
              </button>
            </div>
          </footer>
        </div>
      )}

      {/* ==================== TAB 1: TEST CASES ==================== */}
      {activeTab === 'cases' && (
        <div className="space-y-3">
          {isDraftingScope ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-[12.5px] text-[var(--text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />
                  <span>Analyzing the live page and drafting test cases...</span>
                </div>
                <Skeleton className="h-4 w-16" />
              </div>
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-4 space-y-2.5"
                >
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-14" />
                    <Skeleton className="h-3 w-10" />
                    <Skeleton className="h-3 w-16" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                  <Skeleton className={cn('h-4', idx === 0 ? 'w-2/3' : idx === 1 ? 'w-1/2' : 'w-3/5')} />
                </div>
              ))}
            </div>
          ) : (
            <>
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
            <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {caseFilterOptions.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => {
                      setCaseFilter(f)
                      setExpandedCaseId(undefined)
                    }}
                    className={cn(
                      'px-2.5 py-1 rounded-md text-[12px] font-medium capitalize transition-colors cursor-pointer',
                      caseFilter === f
                        ? 'bg-[var(--text)] text-[var(--surface)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                    )}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <span className="text-[11.5px] text-[var(--text-muted)]">{filteredCases.length} cases</span>
            </div>
          </div>

          {filteredCases.length === 0 ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              No test cases match this filter.
            </div>
          ) : (
            filteredCases.map((testCase) => {
              const selectedCase = testCase
              const effectiveCaseSubTab: 'trace' | 'network' =
                caseSubTab === 'network' && selectedCase.findings.length === 0 ? 'trace' : caseSubTab
              const isExpanded =
                expandedCaseId === undefined
                  ? testCase.id === defaultExpandedCaseId
                  : expandedCaseId === testCase.id
              const dotCls =
                testCase.status === 'passed'
                  ? 'bg-emerald-500'
                  : testCase.rawStatus === 'blocked'
                    ? 'bg-amber-500'
                    : testCase.status === 'failed'
                      ? 'bg-rose-500'
                      : testCase.status === 'in_progress'
                        ? 'bg-sky-500 animate-pulse'
                        : 'bg-neutral-400'

              return (
                <section key={testCase.id} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() => {
                      setExpandedCaseId(isExpanded ? null : testCase.id)
                      setHighlightedStepId(null)
                      setScreenshotStepId(null)
                      setCaseSubTab('trace')
                    }}
                    className="w-full px-4 py-3.5 flex items-center justify-between gap-4 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                        <span className="inline-flex items-center gap-1.5 mono-data">
                          <span className={cn('h-1.5 w-1.5 rounded-full', dotCls)} />
                          {testCase.rawStatus}
                        </span>
                        <span className="mono-data">{testCase.code}</span>
                        <span className="capitalize">{testCase.area}</span>
                        <span>{formatRiskLabel(testCase.risk)}</span>
                        <span className="mono-data">{testCase.steps.length} steps · {formatSec(testCase.durationMs)}</span>
                        {testCase.actionableBugCount > 0 && (
                          <span className="px-2 py-0.5 rounded-full border border-amber-500/30 bg-amber-500/10 text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                            {testCase.actionableBugCount} {testCase.actionableBugCount === 1 ? 'bug' : 'bugs'}
                          </span>
                        )}
                      </div>
                      <div className="text-[13px] font-semibold text-[var(--text)] leading-snug">
                        {testCase.title}
                      </div>
                    </div>
                    {isExpanded ? (
                      <ChevronUp className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                    ) : (
                      <ChevronDown className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                    )}
                  </button>

                  {isExpanded && (
                    <div className="border-t border-[var(--border)] p-4 sm:p-5 space-y-5">
                      <>
                {/* Case Detail Sub-tabs */}
                <div className="flex items-center gap-6 border-b border-[var(--border)]">
                  {(
                    [
                      {
                        id: 'trace' as const,
                        label: selectedCase.status === 'failed' ? 'Failure & Trace' : 'Steps & Trace',
                      },
                      ...(selectedCase.findings.length > 0
                        ? [
                            {
                              id: 'network' as const,
                              label: `Network & Console (${selectedCase.findings.length})`,
                            },
                          ]
                        : []),
                    ] satisfies Array<{ id: 'trace' | 'network'; label: string }>
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setCaseSubTab(st.id)}
                      className={cn(
                        'pb-2 text-[12.5px] font-medium border-b-2 transition-colors -mb-px cursor-pointer',
                        effectiveCaseSubTab === st.id
                          ? 'border-[var(--text)] text-[var(--text)] font-semibold'
                          : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'
                      )}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>

                {/* Sub-tab 1: Failure & Trace / Execution Steps */}
                {effectiveCaseSubTab === 'trace' && (
                  <div className="space-y-4">
                    {/* Error Banner when Failed */}
                    {selectedCase.status === 'failed' && selectedCase.failureInfo && (
                      <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.04] overflow-hidden">
                        <div className="px-4 py-2.5 border-b border-rose-500/20 flex items-center justify-between gap-3">
                          <span className="text-[12.5px] font-semibold text-rose-600 dark:text-rose-400">
                            {selectedCase.failureInfo.headline}
                          </span>
                          <span className="text-[11.5px] mono-data text-rose-500">
                            {fallbackPath}
                          </span>
                        </div>
                        <div className="px-4 py-3 text-[12.5px] mono-data text-[var(--text)] leading-relaxed">
                          {selectedCase.failureInfo.explanation}
                        </div>
                      </div>
                    )}

                    {/* Root Cause & Suggested Fix */}
                    {selectedCase.status === 'failed' && selectedCase.suggestedFix && (
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)]/30 overflow-hidden">
                        <div className="px-4 py-2.5 border-b border-[var(--border)] flex items-center gap-2 text-[12.5px] font-semibold text-[var(--text)]">
                          <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                          Root Cause &amp; Suggested Fix
                        </div>
                        <div className="px-4 py-3 text-[12.5px] text-[var(--text-muted)] space-y-1.5">
                          {selectedCase.note &&
                            !(
                              selectedCase.steps.length > 0 &&
                              /^not attempted before finish$/i.test(selectedCase.note.trim())
                            ) && <p className="text-[var(--text)]">{selectedCase.note}</p>}
                          <p>{selectedCase.suggestedFix}</p>
                        </div>
                      </div>
                    )}

                    {/* Execution Steps */}
                    <div className="rounded-xl border border-[var(--border)] overflow-hidden">
                      <div className="px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface-elevated)]/40 text-[12.5px] font-semibold text-[var(--text)]">
                        Execution Steps
                      </div>

                      {selectedCase.steps.length === 0 ? (
                        <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
                          {selectedCase.note || 'No individual steps recorded for this test case yet.'}
                        </div>
                      ) : (
                        <div className="divide-y divide-[var(--border)]">
                          {selectedCase.steps.map((log, sIdx) => {
                            const isFail = log.status === 'failed'
                            const isHl = highlightedStepId === log.id
                            const showScreenshot = screenshotStepId === log.id
                            const dotCls =
                              log.status === 'passed'
                                ? 'bg-emerald-500'
                                : isFail
                                  ? 'bg-rose-500'
                                  : 'bg-neutral-400'
                            const stepShot = resolveScreenshotUrl(log)
                            const errMsg =
                              log.errorMessage ||
                              (log as any)?.responseSummary?.detail ||
                              ((log as any)?.requestSummary?.blockedReasons || []).join('; ')
                            const requestSummary = (log as any)?.requestSummary || {}
                            const responseSummary = (log as any)?.responseSummary || {}
                            const actions = Array.isArray(requestSummary.actions)
                              ? requestSummary.actions.filter((item: unknown): item is string => typeof item === 'string')
                              : []
                            const expected = describeExpectation(requestSummary.expect)
                            const relatedFindings = selectedCase.findings.filter(
                              (finding) => finding.stepId === extractAutoStepId(log)
                            )
                            return (
                              <div
                                key={log.id}
                                className={cn(
                                  'px-4 py-2.5 transition-colors',
                                  isHl ? 'bg-indigo-500/[0.06]' : ''
                                )}
                              >
                                <div className="flex items-center justify-between gap-3">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setHighlightedStepId((prev) => (prev === log.id ? null : log.id))
                                    }
                                    className="flex items-center gap-2.5 text-left min-w-0 flex-1 cursor-pointer"
                                  >
                                    <span className="text-[11.5px] mono-data text-[var(--text-muted)] w-5 shrink-0">
                                      {sIdx + 1}.
                                    </span>
                                    <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotCls)} />
                                    <span className="text-[12.5px] mono-data text-[var(--text)] truncate">
                                      {getStepTitle(log)}
                                    </span>
                                  </button>
                                  <div className="flex items-center gap-3 shrink-0">
                                    {stepShot && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setScreenshotStepId((prev) => (prev === log.id ? null : log.id))
                                        }
                                        className="text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                                        aria-expanded={showScreenshot}
                                      >
                                        {showScreenshot ? 'Hide Screenshot' : 'Screenshot'}
                                      </button>
                                    )}
                                    <span className="text-[11.5px] mono-data text-[var(--text-muted)]">
                                      {formatSec(log.durationMs)}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setHighlightedStepId((prev) => (prev === log.id ? null : log.id))
                                      }
                                      className="text-[var(--text-muted)] hover:text-[var(--text)] cursor-pointer"
                                      aria-label={isHl ? 'Collapse step' : 'Expand step'}
                                    >
                                      {isHl ? (
                                        <ChevronUp className="h-3.5 w-3.5" />
                                      ) : (
                                        <ChevronDown className="h-3.5 w-3.5" />
                                      )}
                                    </button>
                                  </div>
                                </div>

                                {isHl && (
                                  <div className="mt-2 pl-9 space-y-2 text-[11.5px]">
                                    {requestSummary.thought && (
                                      <div className="text-[var(--text-muted)]">
                                        <span className="font-semibold text-[var(--text)]">Agent intent: </span>
                                        {requestSummary.thought}
                                      </div>
                                    )}
                                    {actions.length > 0 && (
                                      <div className="text-[var(--text-muted)]">
                                        <span className="font-semibold text-[var(--text)]">Action: </span>
                                        {actions.join('; ')}
                                      </div>
                                    )}
                                    {expected && (
                                      <div className="text-[var(--text-muted)]">
                                        <span className="font-semibold text-[var(--text)]">Expected: </span>
                                        {expected}
                                      </div>
                                    )}
                                    <div className={cn('text-[var(--text-muted)]', isFail && 'text-rose-600 dark:text-rose-400')}>
                                      <span className="font-semibold text-[var(--text)]">
                                        {isFail ? 'Observed / error: ' : 'Result: '}
                                      </span>
                                      {formatStepDetailText(
                                        responseSummary.detail ||
                                          errMsg ||
                                          (log as any).verifiedSummary ||
                                          (isFail ? 'The expected result was not confirmed.' : 'Verified cleanly.')
                                      )}
                                    </div>
                                    {relatedFindings.map((finding) => (
                                      <div
                                        key={finding.id}
                                        className="rounded-md border border-rose-500/20 bg-rose-500/[0.04] px-2.5 py-2 text-rose-700 dark:text-rose-300"
                                      >
                                        <span className="font-semibold">{finding.title}: </span>
                                        {finding.detail}
                                      </div>
                                    ))}
                                    {!isFail && (
                                      <div className="text-[var(--text-muted)]">
                                        Page: {requestSummary.postUrl || requestSummary.preUrl || fallbackPath}
                                      </div>
                                    )}
                                  </div>
                                )}

                                {stepShot && showScreenshot && (
                                  <div className="mt-2 ml-9 rounded-lg border border-[var(--border)] bg-black/5 p-2">
                                    <img
                                      src={stepShot}
                                      alt={`Step ${sIdx + 1} screenshot`}
                                      className="w-full max-h-[380px] object-contain rounded border border-[var(--border)]"
                                    />
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Sub-tab 2: Network & Console */}
                {effectiveCaseSubTab === 'network' && (
                  <div className="space-y-2.5">
                    {selectedCase.findings.map((f) => (
                      <div
                        key={f.id}
                        className="rounded-xl border border-[var(--border)] p-3.5 space-y-1 text-[12px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-[var(--text)]">{f.title}</span>
                          <span className="px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-elevated)] text-[10.5px] uppercase font-medium text-[var(--text-muted)]">
                            {f.severity}
                          </span>
                        </div>
                        <div className="text-[var(--text-muted)]">{f.detail}</div>
                      </div>
                    ))}
                  </div>
                )}
                      </>
                    </div>
                  )}
                </section>
              )
            })
          )}
            </>
          )}
        </div>
      )}

      {/* ==================== TAB 2: BUGS (1-row Accordion Stack + Minor Suggestions) ==================== */}
      {activeTab === 'bugs' && (
        <div className="space-y-4">
          {bugCards.length > 0 && (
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
                All ({bugCards.length})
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

          {bugCards.length === 0 ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-[13px] text-[var(--text-muted)]">
              No critical, major, or minor bugs were detected in this run.
            </div>
          ) : (
            filteredBugCards.map((b, idx) => {
              const isExpanded = expandedBugKeys[b.key] ?? idx === 0
              const sevDot =
                b.severity === 'critical' || b.severity === 'major' ? 'bg-rose-500' : 'bg-amber-500'
              const badgeCls =
                b.severity === 'critical'
                  ? 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'
                  : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)]'
              return (
                <div
                  key={b.key}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedBugKeys((prev) => ({ ...prev, [b.key]: !isExpanded }))
                    }
                    className="w-full px-5 py-3.5 flex items-center justify-between gap-4 text-left hover:bg-[var(--hover-row)] transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 flex-wrap min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', sevDot)} />
                      <span className="text-[12px] mono-data text-[var(--text-muted)]">{b.code}</span>
                      <span className="text-[13px] font-semibold text-[var(--text)] truncate">
                        {b.title}
                      </span>
                      <span className={cn('px-2 py-0.5 rounded border text-[11px] font-medium capitalize', badgeCls)}>
                        {b.severity} · {b.stepLabel}
                      </span>
                    </div>
                    <span className="text-[12px] text-[var(--text-muted)] inline-flex items-center gap-1 shrink-0">
                      {isExpanded ? 'Hide' : 'Show'}
                      {isExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="border-t border-[var(--border)] px-5 py-4 space-y-4">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-[12.5px]">
                        <div className="space-y-1">
                          <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                            Expected
                          </div>
                          <p className="text-[var(--text)] leading-relaxed">{b.expected}</p>
                        </div>
                        <div className="space-y-1">
                          <div className="text-[10.5px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                            Actual
                          </div>
                          <p className="text-[var(--text)] leading-relaxed">{b.actual}</p>
                        </div>
                      </div>

                      <div className="pt-3 border-t border-[var(--border)] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[12px]">
                        <div className="text-[var(--text-muted)]">
                          <strong className="text-[var(--text)]">Suggested Fix:</strong> {b.suggestedFix}
                        </div>
                        {b.jumpLogId && (
                          <button
                            type="button"
                            onClick={() => jumpToStep(b.jumpLogId)}
                            className="text-[12px] font-semibold text-[var(--text)] hover:underline shrink-0 cursor-pointer"
                          >
                            View {b.stepLabel} →
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })
          )}

          <MinorSuggestionsCard
            findings={infoFindings}
            logs={run.stepLogs || []}
            fallbackPath={fallbackPath}
          />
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

      {/* ==================== TAB 4: VIDEO ==================== */}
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
  )
}
