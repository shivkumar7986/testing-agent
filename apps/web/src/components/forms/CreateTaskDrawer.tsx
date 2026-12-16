'use client'

// Slide-over drawer for creating and editing autonomous testing tasks, including drafts linked from tracked issues.
// Main entry point: CreateTaskDrawer (supports controlled props or global useUIStore drawer state).
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { X, Sparkles, Lock, Video, Check, RotateCw, Link2 } from 'lucide-react'
import type { TaskDraftFromIssue } from '@testing-agent/shared'
import { apiClient } from '@/lib/apiClient'
import type { Website } from '@/mocks/data/websites.mock'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { useUIStore } from '@/stores/ui.store'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'

// --- Types & Constants ---

type TaskPriority = 'high' | 'medium' | 'low'

interface CreateTaskDrawerProps {
  open?: boolean
  onClose?: () => void
  onSuccess?: () => void
  initialDraft?: TaskDraftFromIssue | null
}

const PRIORITY_OPTIONS: ReadonlyArray<{ value: TaskPriority; label: string }> = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

// --- Helpers ---

// Normalizes legacy P0-P3 and modern high/medium/low priority values for the drawer control.
function normalizeTaskPriority(raw?: string | null): TaskPriority {
  const normalized = (raw || '').trim().toLowerCase()
  if (normalized === 'high' || normalized === 'p0') return 'high'
  if (normalized === 'low' || normalized === 'p3') return 'low'
  return 'medium'
}

// --- Component ---

// Renders the task create/edit slide-over drawer with optional pre-fill from a tracked issue draft.
export function CreateTaskDrawer({
  open: propOpen,
  onClose: propOnClose,
  onSuccess: propOnSuccess,
  initialDraft: propInitialDraft,
}: CreateTaskDrawerProps) {
  const router = useRouter()
  const { formDrawer, formDrawerData, closeFormDrawer } = useUIStore()
  const isOpen = propOpen !== undefined ? propOpen : formDrawer === 'create-task'
  const rawClose = propOnClose || closeFormDrawer

  const [websites, setWebsites] = useState<Website[]>([])
  const [selectedWebsiteId, setSelectedWebsiteId] = useState('')
  const [title, setTitle] = useState('')
  const [instruction, setInstruction] = useState('')
  const [priority, setPriority] = useState<TaskPriority>('medium')
  const [role, setRole] = useState('Admin')
  const [startPath, setStartPath] = useState('')
  const [recordVideo, setRecordVideo] = useState(false)
  const [formValidation, setFormValidation] = useState<'auto' | 'always' | 'off'>('auto')
  const [sourceIssueId, setSourceIssueId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [isGoalFocused, setIsGoalFocused] = useState(false)
  const [goalSuggestion, setGoalSuggestion] = useState<string | null>(null)
  const [suggestLoading, setSuggestLoading] = useState(false)
  const [suggestTick, setSuggestTick] = useState(0)
  const [isSuggestionDismissed, setIsSuggestionDismissed] = useState(false)
  const [keptGoalValue, setKeptGoalValue] = useState<string | null>(null)
  const goalTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const suggestSeqRef = useRef(0)
  const lastHandledTickRef = useRef(0)
  const isGoalFocusedRef = useRef(false)
  isGoalFocusedRef.current = isGoalFocused

  const editingTask = formDrawerData?.task as any | undefined
  const activeDraft: TaskDraftFromIssue | null =
    propInitialDraft !== undefined
      ? propInitialDraft
      : ((formDrawerData?.initialDraft as TaskDraftFromIssue | null | undefined) ?? null)
  // Lock website selection when tied to an existing website context, edited task, or issue draft
  const isWebsiteLocked = Boolean(
    formDrawerData?.websiteId || editingTask || activeDraft?.websiteId
  )

  const handleClose = useCallback(() => {
    setSourceIssueId(null)
    rawClose()
  }, [rawClose])

  useEffect(() => {
    function loadSites() {
      apiClient.getWebsites().then((sites) => {
        const activeSites = sites.filter((s) => s.status !== 'archived')
        setWebsites(activeSites)
        const preferredWebsiteId =
          editingTask?.websiteId || activeDraft?.websiteId || formDrawerData?.websiteId
        if (preferredWebsiteId) {
          setSelectedWebsiteId(preferredWebsiteId)
        } else if (
          activeSites.length > 0 &&
          (!selectedWebsiteId || !activeSites.some((s) => s.id === selectedWebsiteId))
        ) {
          setSelectedWebsiteId(activeSites[0].id)
        }
      })
    }

    if (isOpen) {
      if (editingTask) {
        setTitle(editingTask.title || '')
        setInstruction(editingTask.prompt || editingTask.instruction || '')
        setPriority(normalizeTaskPriority(editingTask.priority))
        setRole(editingTask.roleName || editingTask.role || 'Admin')
        setStartPath(editingTask.autonomousConfig?.startPath || '')
        setRecordVideo(editingTask.autonomousConfig?.recordVideo === true)
        const fv = editingTask.autonomousConfig?.formValidation
        setFormValidation(fv === 'always' || fv === 'off' ? fv : 'auto')
        setSourceIssueId(null)
        setKeptGoalValue(null)
        if (editingTask.websiteId) setSelectedWebsiteId(editingTask.websiteId)
      } else if (activeDraft) {
        setTitle(activeDraft.title || '')
        setInstruction(activeDraft.prompt || '')
        setPriority(normalizeTaskPriority(activeDraft.priority))
        setRole('Admin')
        setStartPath(activeDraft.startPath || '')
        setRecordVideo(false)
        setFormValidation('auto')
        setSourceIssueId(activeDraft.sourceIssueId || null)
        // Treat pre-filled issue prompt as already accepted so focusing does not auto-overwrite it
        setKeptGoalValue(activeDraft.prompt?.trim() || null)
        if (activeDraft.websiteId) setSelectedWebsiteId(activeDraft.websiteId)
      } else {
        setTitle('')
        setInstruction('')
        setPriority('medium')
        setRole('Admin')
        setStartPath('')
        setRecordVideo(false)
        setFormValidation('auto')
        setSourceIssueId(null)
        setKeptGoalValue(null)
        if (formDrawerData?.websiteId) {
          setSelectedWebsiteId(formDrawerData.websiteId)
        }
      }
      loadSites()
      setIsGoalFocused(false)
      isGoalFocusedRef.current = false
      setGoalSuggestion(null)
      setSuggestLoading(false)
      setSuggestTick(0)
      lastHandledTickRef.current = 0
      setIsSuggestionDismissed(false)

      window.addEventListener('testing_agent_websites_changed', loadSites)
      return () => {
        window.removeEventListener('testing_agent_websites_changed', loadSites)
      }
    } else {
      setSourceIssueId(null)
      setIsGoalFocused(false)
      isGoalFocusedRef.current = false
      setGoalSuggestion(null)
      setSuggestLoading(false)
      setSuggestTick(0)
      lastHandledTickRef.current = 0
      setIsSuggestionDismissed(false)
      setKeptGoalValue(null)
    }
  }, [isOpen, formDrawerData, propInitialDraft])

  useEffect(() => {
    setSuggestLoading(false)

    if (!isOpen || !isGoalFocused) {
      return
    }

    const trimmedTitle = title.trim()
    const trimmedStartPath = startPath.trim()
    const trimmedGoal = instruction.trim()
    const isRefresh = suggestTick > lastHandledTickRef.current

    const hasEnoughContext =
      trimmedTitle.length >= 3 ||
      trimmedGoal.length >= 3 ||
      trimmedStartPath.length >= 3
    if (!hasEnoughContext) {
      return
    }

    if (isSuggestionDismissed && !isRefresh) {
      return
    }

    if (keptGoalValue !== null && trimmedGoal === keptGoalValue && !isRefresh) {
      return
    }

    const seq = ++suggestSeqRef.current
    const controller = new AbortController()
    const delay = isRefresh ? 0 : 550
    const timer = setTimeout(async () => {
      lastHandledTickRef.current = suggestTick
      setSuggestLoading(true)
      try {
        const res = await apiClient.suggestTaskGoal(
          {
            websiteId: selectedWebsiteId || undefined,
            title: trimmedTitle.length >= 3 ? trimmedTitle : (trimmedGoal || trimmedStartPath),
            startPath: trimmedStartPath || undefined,
            currentGoal: trimmedGoal || undefined,
          },
          controller.signal
        )
        if (controller.signal.aborted || suggestSeqRef.current !== seq || !isGoalFocusedRef.current) {
          return
        }
        const next = res?.suggestion?.trim()
        if (next && next !== trimmedGoal) {
          setGoalSuggestion(next)
        } else {
          setGoalSuggestion(null)
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) return
        if (suggestSeqRef.current === seq && isGoalFocusedRef.current) {
          setGoalSuggestion(null)
        }
      } finally {
        if (!controller.signal.aborted && suggestSeqRef.current === seq) {
          setSuggestLoading(false)
        }
      }
    }, delay)

    return () => {
      suggestSeqRef.current += 1
      clearTimeout(timer)
      controller.abort()
    }
  }, [
    isOpen,
    isGoalFocused,
    selectedWebsiteId,
    title,
    startPath,
    instruction,
    suggestTick,
    isSuggestionDismissed,
    keptGoalValue,
  ])

  function handleKeepSuggestion() {
    if (!goalSuggestion) return
    const kept = goalSuggestion.trim()
    setKeptGoalValue(kept)
    setInstruction(kept)
    setGoalSuggestion(null)
    setSuggestLoading(false)
    lastHandledTickRef.current = suggestTick
    setIsSuggestionDismissed(false)
    requestAnimationFrame(() => {
      const el = goalTextareaRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(kept.length, kept.length)
      }
    })
  }

  function handleDismissSuggestion() {
    setIsSuggestionDismissed(true)
    setGoalSuggestion(null)
    setSuggestLoading(false)
    lastHandledTickRef.current = suggestTick
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) handleClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, handleClose])

  if (!isOpen) return null

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmedTitle = title.trim()
    const trimmedGoal = instruction.trim()
    if (trimmedTitle.length < 2) {
      toast.error('Please enter a task title (at least 2 characters)')
      return
    }
    if (trimmedGoal.length < 5) {
      toast.error('Please enter a Goal / What to Test (at least 5 characters)')
      goalTextareaRef.current?.focus()
      return
    }

    const autonomousConfig = {
      goal: trimmedGoal,
      ...(startPath.trim() ? { startPath: startPath.trim() } : {}),
      vision: 'on_demand' as const,
      recordVideo,
      formValidation,
      budget: { maxSteps: 60 },
    }

    setLoading(true)
    try {
      if (editingTask) {
        await apiClient.updateTask(editingTask.id, {
          title: trimmedTitle,
          prompt: trimmedGoal,
          instruction: trimmedGoal,
          autonomousConfig,
        })
        toast.success('Task updated')
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
        }
        handleClose()
        if (propOnSuccess) propOnSuccess()
        return
      }

      const selectedSite = websites.find((w) => w.id === selectedWebsiteId)
      const created = await apiClient.createTask({
        websiteId: selectedWebsiteId,
        websiteName: selectedSite?.name || 'Logistics Portal',
        title: trimmedTitle,
        instruction: trimmedGoal,
        prompt: trimmedGoal,
        priority,
        role,
        roleName: role,
        autonomousConfig,
        status: 'draft',
        ...(sourceIssueId ? { sourceIssueId } : {}),
      })
      toast.success('Task created successfully')
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('testing_agent_tasks_changed'))
        if (sourceIssueId) {
          window.dispatchEvent(
            new CustomEvent('testing_agent_issues_changed', { detail: { issueId: sourceIssueId } })
          )
        }
      }
      const onSuccessCb = propOnSuccess || formDrawerData?.onSuccess
      handleClose()
      if (onSuccessCb) onSuccessCb()
      router.push(`/tasks/${created.id}`)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save task')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[100] flex justify-end">
      {/* Blurred Backdrop */}
      <div
        className="fixed inset-0 bg-[var(--overlay-bg)] backdrop-blur-[7px] transition-opacity animate-fade-in"
        onClick={handleClose}
        aria-hidden="true"
      />

      {/* Slide-over Drawer Panel */}
      <div
        className="relative z-10 w-full max-w-[500px] h-screen bg-[var(--surface)] border-l border-[var(--border)] shadow-2xl flex flex-col justify-between animate-slide-in-right select-text"
        role="dialog"
        aria-modal="true"
      >
        <form onSubmit={handleSubmit} className="h-full flex flex-col justify-between">
          {/* Header & Fields */}
          <div className="px-8 pt-8 pb-4 space-y-5 overflow-y-auto flex-1">
            {/* Header */}
            <div className="flex items-start justify-between pb-1">
              <div>
                <h2 className="text-[20px] font-bold text-[var(--text)] tracking-tight leading-snug flex items-center gap-1.5">
                  <Sparkles className="h-4 w-4 text-[var(--primary)] shrink-0" />
                  <span>{editingTask ? 'Edit Task' : 'Create Task'}</span>
                </h2>
                <p className="text-[13px] text-[var(--text-muted)] mt-0.5">
                  Configure the target application, goal, and validation rules.
                </p>
              </div>
              <button
                type="button"
                onClick={handleClose}
                className="rounded-[6px] p-1 text-[var(--text-muted)] hover:text-[var(--text)] transition-colors cursor-pointer"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {sourceIssueId && !editingTask && (
              <div className="flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-[12px] text-sky-800 dark:text-sky-200">
                <Link2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                <span>Linked to tracked issue — re-running will verify fix.</span>
              </div>
            )}

            {/* Website */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Website <span className="text-rose-500">*</span>
                </label>
                {isWebsiteLocked && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-mono font-medium text-amber-500 bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20">
                    <Lock className="h-3 w-3" /> Locked
                  </span>
                )}
              </div>
              <select
                value={selectedWebsiteId}
                disabled={isWebsiteLocked}
                onChange={(e) => setSelectedWebsiteId(e.target.value)}
                className={cn(
                  'w-full h-11 px-3.5 text-[14px] rounded-lg border transition-all',
                  isWebsiteLocked
                    ? 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)] cursor-not-allowed select-none opacity-90'
                    : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] cursor-pointer'
                )}
              >
                {websites.map((w) => (
                  <option key={w.id} value={w.id} className="bg-[var(--surface)] text-[var(--text)]">
                    {w.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Title */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text)]">
                Title <span className="text-rose-500">*</span>
              </label>
              <input
                type="text"
                required
                placeholder="e.g. Verify login and filter active shipments"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
                autoFocus
              />
            </div>

            {/* Record Video Toggle */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Video className="h-4 w-4 text-[var(--primary)] shrink-0" />
                <span className="text-[13px] font-medium text-[var(--text)]">Record Video</span>
              </div>
              <Switch
                checked={recordVideo}
                onCheckedChange={setRecordVideo}
                aria-label="Record Video"
              />
            </div>

            {/* Priority */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
              <label className="text-[13px] font-medium text-[var(--text)]">Priority</label>
              <div
                role="radiogroup"
                aria-label="Task Priority"
                className="inline-flex items-center rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] p-0.5"
              >
                {PRIORITY_OPTIONS.map((opt) => {
                  const active = priority === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setPriority(opt.value)}
                      className={cn(
                        'px-2.5 py-1 text-[12px] font-medium rounded transition-colors cursor-pointer',
                        active
                          ? 'bg-[var(--primary)] text-[var(--primary-text)]'
                          : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                      )}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Form Validation Mode */}
            <div className="space-y-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <label className="text-[13px] font-medium text-[var(--text)]">
                  Form Validation
                </label>
                <div
                  role="radiogroup"
                  aria-label="Form Validation Mode"
                  className="inline-flex items-center rounded-md border border-[var(--border)] bg-[var(--surface-elevated)] p-0.5"
                >
                  {(
                    [
                      { value: 'auto', label: 'Auto' },
                      { value: 'always', label: 'Always' },
                      { value: 'off', label: 'Off' },
                    ] as const
                  ).map((opt) => {
                    const active = formValidation === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setFormValidation(opt.value)}
                        className={`px-2.5 py-1 text-[12px] font-medium rounded transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--primary)] text-[var(--primary-text)]'
                            : 'text-[var(--text-muted)] hover:text-[var(--text)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
              <p className="text-[11.5px] leading-4 text-[var(--text-muted)]">
                {formValidation === 'auto'
                  ? 'Run validation on form creation, registration, or validation goals.'
                  : formValidation === 'always'
                  ? 'Run full negative & boundary checks on every form (including login).'
                  : 'Skip automated form validation checks for faster flows.'}
              </p>
            </div>

            <div className="space-y-1.5">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Start Path
                </label>
                <input
                  type="text"
                  placeholder="e.g. /admin/staff (leave empty to start from home)"
                  value={startPath}
                  onChange={(e) => setStartPath(e.target.value)}
                  className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all"
                />
            </div>

            {/* Instructions */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text)]">
                Goal / What to Test <span className="text-rose-500">*</span>
              </label>
              <textarea
                ref={goalTextareaRef}
                required
                minLength={5}
                rows={5}
                placeholder="Describe the goal and expected outcome (required)..."
                value={instruction}
                onFocus={() => {
                  isGoalFocusedRef.current = true
                  setIsGoalFocused(true)
                }}
                onBlur={() => {
                  isGoalFocusedRef.current = false
                  setIsGoalFocused(false)
                  setSuggestLoading(false)
                  setGoalSuggestion(null)
                  lastHandledTickRef.current = suggestTick
                }}
                onChange={(e) => {
                  const nextVal = e.target.value
                  const trimmedChanged = nextVal.trim() !== instruction.trim()
                  setInstruction(nextVal)
                  setIsSuggestionDismissed(false)
                  lastHandledTickRef.current = suggestTick
                  if (keptGoalValue !== null && nextVal.trim() !== keptGoalValue) {
                    setKeptGoalValue(null)
                  }
                  if (trimmedChanged || (goalSuggestion && nextVal.trim() === goalSuggestion)) {
                    setGoalSuggestion(null)
                  }
                }}
                onKeyDown={(e) => {
                  if (!isGoalFocused || isSuggestionDismissed || suggestLoading || !goalSuggestion) {
                    return
                  }
                  if (e.key === 'Tab' && !e.shiftKey) {
                    e.preventDefault()
                    handleKeepSuggestion()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    e.nativeEvent.stopPropagation()
                    handleDismissSuggestion()
                  }
                }}
                className="w-full p-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--primary)] focus:ring-2 focus:ring-[var(--ai-ring)] transition-all resize-none"
              />

              {isGoalFocused && !isSuggestionDismissed && suggestLoading && (
                <div
                  onMouseDown={(e) => e.preventDefault()}
                  className="flex items-center gap-2 rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-2 text-[12px] text-[var(--text-muted)]"
                >
                  <Sparkles className="h-3.5 w-3.5 text-[var(--primary)] animate-pulse shrink-0" />
                  <span>Drafting AI goal suggestion...</span>
                </div>
              )}

              {isGoalFocused && !isSuggestionDismissed && !suggestLoading && goalSuggestion && (
                <div
                  onMouseDown={(e) => e.preventDefault()}
                  className="rounded-lg border border-dashed border-[var(--primary)]/45 bg-[var(--primary-tint)]/40 p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--primary)]">
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>AI Suggestion</span>
                      <span className="text-[10.5px] font-normal text-[var(--text-muted)] hidden sm:inline">
                        (Tab to keep)
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleKeepSuggestion}
                        className="inline-flex items-center gap-1 h-6 px-2.5 rounded-[5px] bg-[var(--primary)] hover:bg-[var(--primary-hover)] text-[var(--primary-text)] text-[11.5px] font-medium transition-colors cursor-pointer"
                      >
                        <Check className="h-3 w-3" /> Keep
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setIsSuggestionDismissed(false)
                          setKeptGoalValue(null)
                          setSuggestTick((t) => t + 1)
                        }}
                        title="Regenerate suggestion"
                        className="inline-flex items-center justify-center h-6 w-6 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)] transition-colors cursor-pointer"
                      >
                        <RotateCw className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={handleDismissSuggestion}
                        title="Dismiss suggestion (Esc)"
                        className="inline-flex items-center justify-center h-6 w-6 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[var(--text-muted)] hover:text-[var(--text)] transition-colors cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <p className="text-[12.5px] text-[var(--text-muted)] leading-relaxed">
                    {goalSuggestion}
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Bottom Actions */}
          <div className="px-8 py-6 flex items-center justify-end gap-3 bg-[var(--surface)] border-t border-[var(--border)] shrink-0">
            <Button
              type="button"
              variant="secondary"
              onClick={handleClose}
              className="h-10 px-5 text-[13px]"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={loading}
              className="h-10 px-5 text-[13px]"
            >
              {loading ? 'Saving...' : editingTask ? 'Save Changes' : 'Create Task'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}
