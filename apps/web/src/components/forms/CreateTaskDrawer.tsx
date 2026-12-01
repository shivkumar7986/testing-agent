'use client'

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { X, Sparkles, Lock } from 'lucide-react'
import { apiClient } from "@/lib/apiClient"
import type { Website } from '@/mocks/data/websites.mock'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { useUIStore } from '@/stores/ui.store'
import { Button } from '@/components/ui/button'

interface CreateTaskDrawerProps {
  open?: boolean
  onClose?: () => void
  onSuccess?: () => void
}

export function CreateTaskDrawer({
  open: propOpen,
  onClose: propOnClose,
  onSuccess: propOnSuccess,
}: CreateTaskDrawerProps) {
  const router = useRouter()
  const { formDrawer, formDrawerData, closeFormDrawer } = useUIStore()
  const isOpen = propOpen !== undefined ? propOpen : formDrawer === 'create-task'
  const handleClose = propOnClose || closeFormDrawer

  const [websites, setWebsites] = useState<Website[]>([])
  const [selectedWebsiteId, setSelectedWebsiteId] = useState('')
  const [title, setTitle] = useState('')
  const [instruction, setInstruction] = useState('')
  const [priority, setPriority] = useState<'P0' | 'P1' | 'P2' | 'P3'>('P1')
  const [role, setRole] = useState('Admin')
  const [mode, setMode] = useState<'planned' | 'autonomous'>('planned')
  const [startPath, setStartPath] = useState('')
  const [maxSteps, setMaxSteps] = useState(25)
  const [loading, setLoading] = useState(false)

  const editingTask = formDrawerData?.task as any | undefined
  const isWebsiteLocked = Boolean(formDrawerData?.websiteId || editingTask)

  useEffect(() => {
    function loadSites() {
      apiClient.getWebsites().then((sites) => {
        const activeSites = sites.filter((s) => s.status !== 'archived')
        setWebsites(activeSites)
        if (editingTask?.websiteId) {
          setSelectedWebsiteId(editingTask.websiteId)
        } else if (formDrawerData?.websiteId) {
          setSelectedWebsiteId(formDrawerData.websiteId)
        } else if (activeSites.length > 0 && (!selectedWebsiteId || !activeSites.some(s => s.id === selectedWebsiteId))) {
          setSelectedWebsiteId(activeSites[0].id)
        }
      })
    }

    if (isOpen) {
      if (editingTask) {
        setTitle(editingTask.title || '')
        setInstruction(editingTask.prompt || editingTask.instruction || '')
        setPriority(editingTask.priority || 'P1')
        setRole(editingTask.roleName || editingTask.role || 'Admin')
        setMode(editingTask.mode === 'autonomous' ? 'autonomous' : 'planned')
        setStartPath(editingTask.autonomousConfig?.startPath || '')
        setMaxSteps(editingTask.autonomousConfig?.budget?.maxSteps || 25)
        if (editingTask.websiteId) setSelectedWebsiteId(editingTask.websiteId)
      } else {
        setTitle('')
        setInstruction('')
        setPriority('P1')
        setRole('Admin')
        setMode('planned')
        setStartPath('')
        setMaxSteps(25)
        if (formDrawerData?.websiteId) {
          setSelectedWebsiteId(formDrawerData.websiteId)
        }
      }
      loadSites()

      window.addEventListener('testing_agent_websites_changed', loadSites)
      return () => {
        window.removeEventListener('testing_agent_websites_changed', loadSites)
      }
    }
  }, [isOpen, formDrawerData])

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
    const effectiveInstruction =
      instruction.trim() ||
      (mode === 'autonomous'
        ? `Thoroughly test "${title.trim()}"${startPath.trim() ? ` starting at ${startPath.trim()}` : ''}: explore relevant pages, UI, forms, validations, console errors, and network requests.`
        : '')
    if (!title.trim() || !effectiveInstruction) {
      toast.error('Please fill in all required fields')
      return
    }

    const autonomousConfig =
      mode === 'autonomous'
        ? {
            goal: effectiveInstruction,
            ...(startPath.trim() ? { startPath: startPath.trim() } : {}),
            budget: { maxSteps: Math.max(5, Math.min(80, Number(maxSteps) || 25)) },
          }
        : undefined

    setLoading(true)
    try {
      if (editingTask) {
        await apiClient.updateTask(editingTask.id, {
          title: title.trim(),
          prompt: effectiveInstruction,
          instruction: effectiveInstruction,
          mode,
          ...(autonomousConfig ? { autonomousConfig } : {}),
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
        title,
        instruction: effectiveInstruction,
        prompt: effectiveInstruction,
        priority,
        role,
        roleName: role,
        mode,
        ...(autonomousConfig ? { autonomousConfig } : {}),
        status: 'draft',
      })
      toast.success('Task created successfully')
      handleClose()
      if (propOnSuccess) propOnSuccess()
      router.push(`/tasks/${created.id}`)
    } catch {
      toast.error('Failed to create task')
    } finally {
      setLoading(false)
    }
  }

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
        className="relative z-10 w-full max-w-[500px] h-screen bg-[var(--surface)] border-l border-[var(--border)] shadow-2xl flex flex-col justify-between animate-slide-in-right select-text"
        role="dialog"
        aria-modal="true"
      >
        <form onSubmit={handleSubmit} className="h-full flex flex-col justify-between">
          {/* Header & Fields */}
          <div className="px-8 pt-8 pb-4 space-y-4 overflow-y-auto">
            {/* Header */}
            <div className="flex items-center justify-between pb-1">
              <h2 className="text-[20px] font-bold text-[var(--text)] tracking-tight leading-snug flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 text-[#047857]" /> {editingTask ? 'Edit Task' : 'Create Task'}
              </h2>
              <button
                type="button"
                onClick={handleClose}
                className="rounded-[6px] p-1 text-[var(--text-muted)] hover:text-[var(--text)] transition-colors"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Website */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between">
                <label className="block text-[13px] font-medium text-[var(--text)]">
                  Website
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
                    ? 'border-[var(--border)] bg-[var(--hover-subtle)] text-[var(--text-muted)] cursor-not-allowed select-none opacity-90'
                    : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] focus:outline-none focus:border-[#6366F1] focus:ring-2 focus:ring-[#6366F1]/20 cursor-pointer'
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
                Title
              </label>
              <input
                type="text"
                required
                placeholder="e.g. Verify login and filter active shipments"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full h-11 px-3.5 text-[14px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[#6366F1] focus:ring-2 focus:ring-[#6366F1]/20 transition-all"
                autoFocus
              />
            </div>

            {/* Execution Mode */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text)]">
                Execution Mode
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setMode('planned')}
                  className={cn(
                    'px-3 py-2 rounded-lg border text-left transition-all',
                    mode === 'planned'
                      ? 'border-[var(--primary)] bg-[var(--primary)]/10 text-[var(--text)]'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)] hover:text-[var(--text)]'
                  )}
                >
                  <div className="text-[12.5px] font-semibold">Planned</div>
                  <div className="text-[11px] opacity-80">Generate & approve steps</div>
                </button>
                <button
                  type="button"
                  onClick={() => setMode('autonomous')}
                  className={cn(
                    'px-3 py-2 rounded-lg border text-left transition-all',
                    mode === 'autonomous'
                      ? 'border-emerald-500 bg-emerald-500/10 text-[var(--text)]'
                      : 'border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text-muted)] hover:text-[var(--text)]'
                  )}
                >
                  <div className="text-[12.5px] font-semibold flex items-center gap-1">
                    Autonomous Agent
                  </div>
                  <div className="text-[11px] opacity-80">Auto-explore & test goal</div>
                </button>
              </div>
            </div>

            {mode === 'autonomous' && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-[12px] font-medium text-[var(--text-muted)]">
                    Start Path (optional)
                  </label>
                  <input
                    type="text"
                    placeholder="/admin/staff"
                    value={startPath}
                    onChange={(e) => setStartPath(e.target.value)}
                    className="w-full h-9 px-3 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[12px] font-medium text-[var(--text-muted)]">
                    Max Steps
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={80}
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Number(e.target.value) || 25)}
                    className="w-full h-9 px-3 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)]"
                  />
                </div>
              </div>
            )}

            {/* Instructions */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text)]">
                {mode === 'autonomous' ? 'Goal / What to Test (optional)' : 'Instructions'}
              </label>
              <textarea
                rows={5}
                required={mode !== 'autonomous'}
                placeholder={
                  mode === 'autonomous'
                    ? 'Optional: add extra details, or leave empty to test based on Title & Start Path'
                    : 'Describe step-by-step what should be tested...'
                }
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                className="w-full p-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface-elevated)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[#6366F1] focus:ring-2 focus:ring-[#6366F1]/20 transition-all resize-none"
              />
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
