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
        if (editingTask.websiteId) setSelectedWebsiteId(editingTask.websiteId)
      } else {
        setTitle('')
        setInstruction('')
        setPriority('P1')
        setRole('Admin')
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
    if (!title.trim() || !instruction.trim()) {
      toast.error('Please fill in all required fields')
      return
    }

    setLoading(true)
    try {
      if (editingTask) {
        await apiClient.updateTask(editingTask.id, {
          title: title.trim(),
          prompt: instruction.trim(),
          instruction: instruction.trim(),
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
        instruction,
        prompt: instruction,
        priority,
        role,
        roleName: role,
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

            {/* Instructions */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text)]">
                Instructions
              </label>
              <textarea
                rows={6}
                required
                placeholder="Describe step-by-step what should be tested..."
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
