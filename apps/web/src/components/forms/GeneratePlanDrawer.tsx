'use client'

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import {
  X,
  Sparkles,
  Layers,
  Cpu,
  ShieldCheck,
  CheckCircle2,
  FileText,
  Loader2,
  SlidersHorizontal,
} from 'lucide-react'
import { useUIStore } from '@/stores/ui.store'
import { apiClient } from "@/lib/apiClient"
import type { Task } from '@/mocks/data/tasks.mock'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

interface GeneratePlanDrawerProps {
  open?: boolean
  task?: Task | null
  onClose?: () => void
  onSuccess?: (plan: any) => void
}

type CompilationStrategy = 'comprehensive' | 'smoke' | 'regression'

export function GeneratePlanDrawer({
  open: propOpen,
  task: propTask,
  onClose: propOnClose,
  onSuccess: propOnSuccess,
}: GeneratePlanDrawerProps) {
  const router = useRouter()
  const { formDrawer, formDrawerData, closeFormDrawer } = useUIStore()

  const isOpen = propOpen !== undefined ? propOpen : formDrawer === 'generate-plan'
  const rawClose = propOnClose || closeFormDrawer
  const abortRef = React.useRef<AbortController | null>(null)

  const handleClose = () => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
      setLoading(false)
      toast.info('Plan generation cancelled')
    }
    rawClose()
  }

  const [activeTask, setActiveTask] = useState<Task | null>(
    (propTask !== undefined ? propTask : (formDrawerData?.task as Task | null)) || null
  )

  // Form states
  const [strategy, setStrategy] = useState<CompilationStrategy>('comprehensive')
  const [engine, setEngine] = useState<'ollama' | 'gemini' | 'hybrid'>('ollama')
  const [model, setModel] = useState('ollama/qwen2.5:14b')
  const [feedback, setFeedback] = useState('')
  const [includeVisualDifs, setIncludeVisualDiffs] = useState(true)
  const [strictHttpChecks, setStrictHttpChecks] = useState(true)
  const [isolateCookies, setIsolateCookies] = useState(true)
  const [loading, setLoading] = useState(false)
  const [compileStage, setCompileStage] = useState(0)

  useEffect(() => {
    if (!loading) {
      setCompileStage(0)
      return
    }
    const t1 = setTimeout(() => setCompileStage(1), 1200)
    const t2 = setTimeout(() => setCompileStage(2), 4000)
    const t3 = setTimeout(() => setCompileStage(3), 8500)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
      clearTimeout(t3)
    }
  }, [loading])

  const isRegenerate = formDrawerData?.mode === 'regenerate'
  const nextVersion = formDrawerData?.currentVersion ? formDrawerData.currentVersion + 1 : 2

  // Sync incoming task
  useEffect(() => {
    if (propTask) {
      setActiveTask(propTask)
    } else if (formDrawerData?.task) {
      setActiveTask(formDrawerData.task)
    } else if (formDrawerData?.taskId) {
      apiClient.getTaskById(formDrawerData.taskId).then((t) => {
        if (t) setActiveTask(t)
      })
    }
  }, [propTask, formDrawerData])

  // Sync initial task engine + saved provider defaults
  const [providerDefaults, setProviderDefaults] = useState<{
    defaultKind: 'ollama' | 'gemini'
    ollama: string
    gemini: string
  }>({
    defaultKind: 'ollama',
    ollama: 'llama3:8b-instruct-q4_K_M',
    gemini: 'gemini-3.8-flash',
  })
  const [ollamaModels, setOllamaModels] = useState<string[]>([])

  useEffect(() => {
    if (isOpen && process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
      ;(apiClient as any)
        .getProviders()
        .then((list: any[]) => {
          const ol = list.find((p) => p.kind === 'ollama')
          const gm = list.find((p) => p.kind === 'gemini')
          const defaultKind = gm?.isDefault ? 'gemini' : 'ollama'
          setProviderDefaults({
            defaultKind,
            ollama: ol?.defaultModel || 'llama3:8b-instruct-q4_K_M',
            gemini: gm?.defaultModel || 'gemini-3.8-flash',
          })
        })
        .catch(() => {})
      ;(apiClient as any)
        .getOllamaModels()
        .then((models: string[]) => {
          if (Array.isArray(models) && models.length > 0) setOllamaModels(models)
        })
        .catch(() => {})
    }
  }, [isOpen])

  useEffect(() => {
    if (activeTask) {
      const taskEngine = (activeTask.providerKind || activeTask.engine || 'ollama') as 'ollama' | 'gemini' | 'hybrid'
      setEngine(taskEngine)
      setModel(taskEngine === 'gemini' ? providerDefaults.gemini : providerDefaults.ollama)
    }
  }, [activeTask, providerDefaults])

  // Update default model on engine switch
  function handleEngineChange(newEngine: 'ollama' | 'gemini' | 'hybrid') {
    setEngine(newEngine)
    if (newEngine === 'gemini') {
      setModel(providerDefaults.gemini)
    } else if (newEngine === 'ollama') {
      setModel(providerDefaults.ollama)
    } else {
      setModel(providerDefaults.ollama)
    }
  }

  // Escape key handler
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && isOpen) handleClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, handleClose])

  if (!isOpen || !activeTask) return null

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!activeTask) return

    setLoading(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      // Build feedback directive including strategy preferences
      let fullDirective = feedback.trim()
      if (strategy === 'smoke') {
        fullDirective = `[Strategy: Smoke / Critical Path only] ${fullDirective}`
      } else if (strategy === 'regression') {
        fullDirective = `[Strategy: Deep Regression & Boundary Fuzzing] ${fullDirective}`
      }

      const client = apiClient as any
      const opts = {
        providerKind: engine === 'gemini' ? 'gemini' : 'ollama',
        model: model === 'hybrid-fast-verify' ? providerDefaults.ollama : model,
        strategy,
        signal: controller.signal,
        onStage: (stage: string) => {
          if (stage === 'inspecting') setCompileStage(0)
          else if (stage === 'generating') setCompileStage(1)
          else if (stage === 'saving') setCompileStage(3)
        },
      }
      const newPlan =
        isRegenerate && formDrawerData?.planId && typeof client.regeneratePlan === 'function'
          ? await client.regeneratePlan(formDrawerData.planId, fullDirective || undefined, opts)
          : await client.generatePlan(activeTask.id, fullDirective || undefined, opts)

      abortRef.current = null
      toast.success(`Plan v${newPlan.version} compiled successfully!`, {
        description: `${newPlan.cases.length} test cases generated with deterministic assertions.`,
      })

      rawClose()
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('testing_agent_plans_changed'))
      }
      if (propOnSuccess) propOnSuccess(newPlan)
      router.push(`/tasks/${activeTask.id}`)
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      toast.error('Failed to compile test plan', {
        description: err.message || 'An unexpected error occurred.',
      })
    } finally {
      abortRef.current = null
      setLoading(false)
    }
  }

  const promptText = activeTask.prompt || activeTask.instruction || 'No prompt specified.'

  return (
    <div className="fixed inset-0 z-[100] flex justify-end">
      {/* Blurred Backdrop */}
      <div
        className="fixed inset-0 bg-black/45 backdrop-blur-[7px] transition-opacity animate-fade-in"
        onClick={handleClose}
        aria-hidden="true"
      />

      {/* Slide-over Drawer Panel */}
      <div
        className="relative z-10 w-full max-w-[520px] h-screen bg-[var(--surface)] border-l border-[var(--border)] shadow-2xl flex flex-col justify-between animate-slide-in-right select-text"
        role="dialog"
        aria-modal="true"
        aria-labelledby="generate-plan-drawer-title"
      >
        <form onSubmit={handleSubmit} className="h-full flex flex-col justify-between">
          {/* Scrollable Form Body */}
          <div className="px-8 pt-8 pb-5 space-y-6 overflow-y-auto flex-1">
            {/* Header */}
            <div className="flex items-start justify-between pb-1">
              <div>
                <h2
                  id="generate-plan-drawer-title"
                  className="text-[20px] font-bold text-[var(--text)] tracking-tight leading-snug flex items-center gap-2"
                >
                  <Sparkles className="h-5 w-5 text-[#7846b9]" />
                  {isRegenerate ? `Regenerate Test Plan (v${nextVersion})` : 'Generate Test Plan'}
                </h2>
                <p className="text-[13px] text-[var(--text-muted)] mt-0.5">
                  {isRegenerate
                    ? 'Refine test assertions, provide compiler feedback, and generate a new version.'
                    : 'Instruct the AI compiler to generate atomic, executable test cases.'}
                </p>
              </div>
              <button
                type="button"
                onClick={handleClose}
                className="rounded-[6px] p-1 text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Section 1: Task Context Preview Card */}
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-elevated)] p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider flex items-center gap-1.5">
                  <FileText className="h-3.5 w-3.5 text-emerald-500" /> Target Goal
                </span>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--surface)] border border-[var(--border)] text-[var(--text-muted)]">
                  {activeTask.websiteName || 'Application'} · {activeTask.roleName || activeTask.role || 'User'}
                </span>
              </div>
              <p className="text-[13px] font-semibold text-[var(--text)] leading-snug">
                {activeTask.title}
              </p>
              <div className="bg-[var(--surface)] rounded-lg p-2.5 border border-[var(--border)] text-[12px] text-[var(--text-muted)] line-clamp-3 leading-relaxed">
                "{promptText}"
              </div>
            </div>

            {/* Section 2: Compilation Strategy */}
            <div className="space-y-2">
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 flex items-center gap-1.5">
                <Layers className="h-4 w-4 text-emerald-500" />
                Compilation Strategy
              </label>
              <div className="grid grid-cols-1 gap-2">
                {/* Option 1: Comprehensive */}
                <div
                  onClick={() => setStrategy('comprehensive')}
                  className={cn(
                    'p-3 rounded-lg border cursor-pointer transition-all flex items-start gap-3',
                    strategy === 'comprehensive'
                      ? 'border-[#7846b9] bg-[#7846b9]/5 dark:bg-[#7846b9]/10 ring-1 ring-[#7846b9]'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] hover:border-[var(--border-hover)]'
                  )}
                >
                  <div
                    className={cn(
                      'mt-0.5 h-4 w-4 rounded-full border flex items-center justify-center shrink-0',
                      strategy === 'comprehensive'
                        ? 'border-[#7846b9] bg-[#7846b9]'
                        : 'border-[var(--border)]'
                    )}
                  >
                    {strategy === 'comprehensive' && <div className="h-1.5 w-1.5 rounded-full bg-white" />}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold text-[var(--text)]">
                        Comprehensive (Recommended)
                      </span>
                      <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                        Default
                      </span>
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                      Full end-to-end happy path, form validations, boundary checks, and route assertions.
                    </p>
                  </div>
                </div>

                {/* Option 2: Smoke */}
                <div
                  onClick={() => setStrategy('smoke')}
                  className={cn(
                    'p-3 rounded-lg border cursor-pointer transition-all flex items-start gap-3',
                    strategy === 'smoke'
                      ? 'border-[#7846b9] bg-[#7846b9]/5 dark:bg-[#7846b9]/10 ring-1 ring-[#7846b9]'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] hover:border-[var(--border-hover)]'
                  )}
                >
                  <div
                    className={cn(
                      'mt-0.5 h-4 w-4 rounded-full border flex items-center justify-center shrink-0',
                      strategy === 'smoke'
                        ? 'border-[#7846b9] bg-[#7846b9]'
                        : 'border-[var(--border)]'
                    )}
                  >
                    {strategy === 'smoke' && <div className="h-1.5 w-1.5 rounded-full bg-white" />}
                  </div>
                  <div>
                    <span className="text-[13px] font-semibold text-[var(--text)]">
                      Critical Path / Smoke
                    </span>
                    <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                      Fast validation focusing strictly on the critical primary user journey.
                    </p>
                  </div>
                </div>

                {/* Option 3: Regression */}
                <div
                  onClick={() => setStrategy('regression')}
                  className={cn(
                    'p-3 rounded-lg border cursor-pointer transition-all flex items-start gap-3',
                    strategy === 'regression'
                      ? 'border-[#7846b9] bg-[#7846b9]/5 dark:bg-[#7846b9]/10 ring-1 ring-[#7846b9]'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] hover:border-[var(--border-hover)]'
                  )}
                >
                  <div
                    className={cn(
                      'mt-0.5 h-4 w-4 rounded-full border flex items-center justify-center shrink-0',
                      strategy === 'regression'
                        ? 'border-[#7846b9] bg-[#7846b9]'
                        : 'border-[var(--border)]'
                    )}
                  >
                    {strategy === 'regression' && <div className="h-1.5 w-1.5 rounded-full bg-white" />}
                  </div>
                  <div>
                    <span className="text-[13px] font-semibold text-[var(--text)]">
                      Deep Regression & Edge Cases
                    </span>
                    <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                      Adds input fuzzing, negative assertions, session interruption, and error-state validations.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Section 3: AI Engine & Model */}
            <div className="space-y-3">
              <label className="block text-[13px] font-medium text-gray-700 dark:text-gray-300 flex items-center gap-1.5">
                <Cpu className="h-4 w-4 text-emerald-500" />
                AI Compiler Engine
              </label>

              {/* Engine Toggle Buttons */}
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => handleEngineChange('ollama')}
                  className={cn(
                    'h-10 text-[12px] font-medium rounded-lg border transition-all flex items-center justify-center gap-1.5',
                    engine === 'ollama'
                      ? 'border-[#7846b9] bg-[#7846b9] text-white shadow-sm'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] hover:bg-[var(--hover-subtle)]'
                  )}
                >
                  Ollama (Local)
                </button>
                <button
                  type="button"
                  onClick={() => handleEngineChange('gemini')}
                  className={cn(
                    'h-10 text-[12px] font-medium rounded-lg border transition-all flex items-center justify-center gap-1.5',
                    engine === 'gemini'
                      ? 'border-[#7846b9] bg-[#7846b9] text-white shadow-sm'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] hover:bg-[var(--hover-subtle)]'
                  )}
                >
                  Gemini (Cloud)
                </button>
                <button
                  type="button"
                  onClick={() => handleEngineChange('hybrid')}
                  className={cn(
                    'h-10 text-[12px] font-medium rounded-lg border transition-all flex items-center justify-center gap-1.5',
                    engine === 'hybrid'
                      ? 'border-[#7846b9] bg-[#7846b9] text-white shadow-sm'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] hover:bg-[var(--hover-subtle)]'
                  )}
                >
                  Hybrid Engine
                </button>
              </div>

              {/* Model selection */}
              <div className="space-y-1">
                <span className="text-[11px] text-[var(--text-muted)]">Target Model</span>
                <select
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="w-full h-10 px-3 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] focus:outline-none focus:border-[#7846b9] focus:ring-1 focus:ring-[#7846b9]"
                >
                  {engine === 'ollama' && (
                    <>
                      {Array.from(
                        new Set(
                          [
                            providerDefaults.ollama,
                            ...ollamaModels,
                            'llama3:8b-instruct-q4_K_M',
                            'phi3:mini',
                            'qwen2.5:14b',
                          ].filter(Boolean)
                        )
                      ).map((m) => (
                        <option key={m} value={m}>
                          {m}{m === providerDefaults.ollama ? ' (Default)' : ''}
                        </option>
                      ))}
                    </>
                  )}
                  {engine === 'gemini' && (
                    <>
                      {Array.from(
                        new Set(
                          [
                            providerDefaults.gemini,
                            'gemini-3.5-flash-lite',
                            'gemini-3.1-flash-lite',
                            'gemini-flash-lite-latest',
                            'gemini-3.8-flash',
                            'gemini-3.7-flash',
                            'gemini-flash-latest',
                            'gemini-3.1-pro-preview',
                            'gemini-pro-latest',
                          ].filter(Boolean)
                        )
                      ).map((m) => (
                        <option key={m} value={m}>
                          {m}{m === providerDefaults.gemini ? ' (Default)' : ''}
                        </option>
                      ))}
                    </>
                  )}
                  {engine === 'hybrid' && (
                    <option value={providerDefaults.ollama}>
                      Hybrid (Playwright Scout + {providerDefaults.ollama})
                    </option>
                  )}
                </select>
              </div>
            </div>

            {/* Section 4: Refinement Guidance Textarea */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="block text-[13px] font-medium text-[var(--text)] flex items-center gap-1.5">
                  <SlidersHorizontal className="h-4 w-4 text-emerald-500" />
                  {isRegenerate ? 'Refinement Feedback & Directives' : 'Compiler Guidance & Refinements'}
                </label>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {isRegenerate ? 'Required for v' + nextVersion : 'Optional'}
                </span>
              </div>
              <textarea
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                required={isRegenerate}
                placeholder={
                  isRegenerate
                    ? 'e.g. Add strict assertion for ZIP MIME type application/zip and verify session token validity before download...'
                    : 'e.g. Ensure all error states are checked, assert the order token header, and verify toast notification message on submit...'
                }
                className="w-full h-24 px-3.5 py-2.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[#7846b9] focus:ring-2 focus:ring-[#7846b9]/20 transition-all resize-none leading-relaxed"
              />
              <p className="text-[11px] text-[var(--text-muted)]">
                {isRegenerate
                  ? 'AI compiler will incorporate these directives into updated assertions and version diff.'
                  : 'You can specify exact DOM selectors, custom assertion strings, or mock payload values to include.'}
              </p>
            </div>

            {/* Section 5: Verification & Safety Toggles */}
            <div className="space-y-2 pt-1 border-t border-[var(--border)]">
              <label className="block text-[12px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                Verification Safeguards
              </label>

              <div className="space-y-2.5">
                <label className="flex items-center gap-2.5 text-[13px] text-[var(--text)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeVisualDifs}
                    onChange={(e) => setIncludeVisualDiffs(e.target.checked)}
                    className="h-4 w-4 rounded border-[var(--border)] bg-[var(--surface-elevated)] text-[#7846b9] focus:ring-[#7846b9]"
                  />
                  <span>Capture visual screenshots after each DOM state transition</span>
                </label>

                <label className="flex items-center gap-2.5 text-[13px] text-[var(--text)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={strictHttpChecks}
                    onChange={(e) => setStrictHttpChecks(e.target.checked)}
                    className="h-4 w-4 rounded border-[var(--border)] bg-[var(--surface-elevated)] text-[#7846b9] focus:ring-[#7846b9]"
                  />
                  <span>Strict HTTP status validation (assert 200/201 on API endpoints)</span>
                </label>

                <label className="flex items-center gap-2.5 text-[13px] text-[var(--text)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={isolateCookies}
                    onChange={(e) => setIsolateCookies(e.target.checked)}
                    className="h-4 w-4 rounded border-[var(--border)] bg-[var(--surface-elevated)] text-[#7846b9] focus:ring-[#7846b9]"
                  />
                  <span>Isolate session storage and cookies between test cases</span>
                </label>
              </div>
            </div>

            {loading && (
              <div className="rounded-xl border border-[var(--primary)]/30 bg-[var(--primary-tint)] p-4 space-y-3 animate-enter">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full bg-[var(--primary)] animate-pulse" />
                    <span className="text-[13px] font-semibold text-[var(--text)]">
                      Generating Test Plan
                    </span>
                  </div>
                  <span className="mono-data text-[12px] font-semibold text-[var(--primary)]">
                    {[25, 55, 80, 92][compileStage]}%
                  </span>
                </div>

                <div className="h-1.5 w-full rounded-full bg-[var(--track-bg)] overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[var(--primary)] transition-all duration-700 ease-out"
                    style={{ width: `${[25, 55, 80, 92][compileStage]}%` }}
                  />
                </div>

                <div className="space-y-1.5 pt-1">
                  {[
                    'Injecting website config & business rules',
                    `Compiling steps with ${engine === 'gemini' ? 'Gemini' : 'Ollama'} (${model})`,
                    'Validating Playwright JSON schema & locators',
                    'Saving test cases & steps to MySQL',
                  ].map((label, idx) => {
                    const done = compileStage > idx
                    const active = compileStage === idx
                    return (
                      <div key={label} className="flex items-center gap-2 text-[12px]">
                        {done ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-[var(--success)] shrink-0" />
                        ) : active ? (
                          <Loader2 className="h-3.5 w-3.5 text-[var(--primary)] animate-spin shrink-0" />
                        ) : (
                          <span className="h-3.5 w-3.5 rounded-full border border-[var(--border-hover)] shrink-0" />
                        )}
                        <span
                          className={cn(
                            done
                              ? 'text-[var(--text)]'
                              : active
                                ? 'text-[var(--text)] font-medium'
                                : 'text-[var(--text-muted)]'
                          )}
                        >
                          {label}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Bottom Actions Bar */}
          <div className="px-8 py-5 flex items-center justify-between bg-[var(--surface)] shrink-0 border-t border-[var(--border)]">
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
              className="h-10 px-6 text-[13px] gap-2"
            >
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{isRegenerate ? 'Compiling New Version...' : 'Compiling Plan...'}</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-4 w-4" />
                  <span>{isRegenerate ? `✦ Compile New Version (v${nextVersion})` : '✦ Generate Test Plan'}</span>
                </>
              )}
            </Button>
          </div>
        </form>
      </div>
    </div>
  )
}
