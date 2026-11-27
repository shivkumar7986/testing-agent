'use client'

import React, { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAuthStore } from '@/stores/auth.store'
import { SettingsNav } from '@/components/layout/SettingsNav'
import { Check, ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { apiClient } from '@/lib/apiClient'

export default function ProvidersSettingsPage() {
  const router = useRouter()
  const { user } = useAuthStore()

  useEffect(() => {
    if (user?.role === 'qa_engineer') {
      toast.error('Access Denied', {
        description: 'Settings are not available for QA Employees.',
      })
      router.replace('/dashboard')
    } else if (user?.role === 'qa_lead') {
      toast.error('Access Denied', {
        description: 'AI Providers configuration requires Administrator privileges.',
      })
      router.replace('/settings/general')
    }
  }, [user, router])

  const [defaultEngine, setDefaultEngine] = useState<'ollama' | 'gemini'>('ollama')

  // Ollama state
  const [ollamaUrl, setOllamaUrl] = useState('http://127.0.0.1:11434')
  const [ollamaModel, setOllamaModel] = useState('qwen2.5:14b')
  const [ollamaModels, setOllamaModels] = useState<string[]>([])
  const [ollamaTesting, setOllamaTesting] = useState(false)
  const [ollamaLatency, setOllamaLatency] = useState<number | null>(null)
  const [ollamaOk, setOllamaOk] = useState<boolean | null>(null)

  // Gemini state
  const [geminiKey, setGeminiKey] = useState('')
  const [hasGeminiKey, setHasGeminiKey] = useState(false)
  const [showGeminiKey, setShowGeminiKey] = useState(false)
  const [geminiModel, setGeminiModel] = useState('gemini-3.8-flash')
  const [geminiTesting, setGeminiTesting] = useState(false)
  const [geminiLatency, setGeminiLatency] = useState<number | null>(null)
  const [geminiOk, setGeminiOk] = useState<boolean | null>(null)
  const [usageRows, setUsageRows] = useState<any[]>([])

  useEffect(() => {
    if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
      ;(apiClient as any)
        .getProviders()
        .then((list: any[]) => {
          const ol = list.find((p) => p.kind === 'ollama')
          const gm = list.find((p) => p.kind === 'gemini')
          if (ol) {
            if (ol.baseUrl) setOllamaUrl(ol.baseUrl)
            if (ol.defaultModel) setOllamaModel(ol.defaultModel)
            if (ol.isDefault) setDefaultEngine('ollama')
          }
          if (gm) {
            if (gm.defaultModel) setGeminiModel(gm.defaultModel)
            setHasGeminiKey(Boolean(gm.hasApiKey))
            if (gm.isDefault) setDefaultEngine('gemini')
          }
        })
        .catch(() => {})

      ;(apiClient as any)
        .getOllamaModels()
        .then((models: string[]) => {
          if (Array.isArray(models) && models.length > 0) setOllamaModels(models)
        })
        .catch(() => {})

      ;(apiClient as any)
        .getProviderUsage()
        .then((rows: any[]) => {
          if (Array.isArray(rows)) setUsageRows(rows)
        })
        .catch(() => {})
    }
  }, [])

  async function handleDefaultEngineChange(kind: 'ollama' | 'gemini') {
    setDefaultEngine(kind)
    if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
      try {
        await (apiClient as any).updateProvider(kind, { isDefault: true })
        toast.success(`${kind === 'ollama' ? 'Ollama' : 'Gemini'} saved as default engine in MySQL`)
      } catch (err: any) {
        toast.error(err?.message || 'Failed to update default engine')
      }
    } else {
      toast.success(`${kind === 'ollama' ? 'Ollama' : 'Gemini'} set as default engine`)
    }
  }

  async function testOllama() {
    setOllamaTesting(true)
    try {
      if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
        const res = await (apiClient as any).testProvider('ollama')
        setOllamaLatency(res.latencyMs)
        setOllamaOk(res.ok)
        if (res.ok) toast.success(`Ollama connected (${res.latencyMs}ms)`)
        else toast.error(`Ollama unreachable: ${res.detail || 'Check ollama serve'}`)
      } else {
        setOllamaLatency(28)
        setOllamaOk(true)
        toast.success('Ollama connected successfully (200 OK)')
      }
    } catch (err: any) {
      setOllamaOk(false)
      toast.error(err?.message || 'Ollama test failed')
    } finally {
      setOllamaTesting(false)
    }
  }

  async function testGemini() {
    setGeminiTesting(true)
    try {
      if (process.env.NEXT_PUBLIC_USE_MOCKS === 'false') {
        const res = await (apiClient as any).testProvider('gemini')
        setGeminiLatency(res.latencyMs)
        setGeminiOk(res.ok)
        if (res.ok) toast.success(`Gemini API connected (${res.latencyMs}ms)`)
        else toast.error(`Gemini check failed: ${res.detail || 'Invalid or missing key'}`)
      } else {
        setGeminiLatency(140)
        setGeminiOk(true)
        toast.success('Gemini API quota verified')
      }
    } catch (err: any) {
      setGeminiOk(false)
      toast.error(err?.message || 'Gemini test failed')
    } finally {
      setGeminiTesting(false)
    }
  }

  async function handleSave(provider: string) {
    if (process.env.NEXT_PUBLIC_USE_MOCKS !== 'false') {
      toast.success(`Saved configuration for ${provider}`)
      return
    }
    const kind = provider.toLowerCase() === 'gemini' ? 'gemini' : 'ollama'
    try {
      await (apiClient as any).updateProvider(kind, {
        ...(kind === 'ollama'
          ? { baseUrl: ollamaUrl, defaultModel: ollamaModel }
          : { defaultModel: geminiModel, ...(geminiKey.trim() ? { apiKey: geminiKey.trim() } : {}) }),
        isDefault: defaultEngine === kind,
      })
      if (kind === 'gemini' && geminiKey.trim()) {
        setHasGeminiKey(true)
        setGeminiKey('')
      }
      toast.success(`Saved ${kind} configuration to MySQL`)
    } catch (err: any) {
      toast.error(err?.message || `Failed to save ${kind}`)
    }
  }

  return (
    <div className="space-y-6 animate-enter">
      {/* Shared Header */}
      <SettingsNav />

      {/* Row 1: Dual Provider Cards side-by-side */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Card 1: Ollama (Local) */}
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 flex flex-col justify-between space-y-5 shadow-none">
          <div className="space-y-5">
            {/* Top row */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                <span className="font-bold text-[15px] text-[var(--text)]">
                  Ollama
                </span>
                <span className="text-[13px] text-[var(--text-muted)]">
                  (Local)
                </span>
              </div>

              {/* Default engine radio */}
              <label className="flex items-center gap-2 text-[13px] text-[var(--text)] cursor-pointer select-none">
                <input
                  type="radio"
                  name="defaultEngine"
                  checked={defaultEngine === 'ollama'}
                  onChange={() => handleDefaultEngineChange('ollama')}
                  className="h-4 w-4 text-[var(--primary)] focus:ring-[var(--ai-ring)] cursor-pointer"
                />
                <span>Default engine</span>
              </label>
            </div>

            {/* Base URL */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text-muted)]">
                Base URL
              </label>
              <input
                type="text"
                value={ollamaUrl}
                onChange={(e) => setOllamaUrl(e.target.value)}
                className="w-full h-10 px-3.5 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
              />
            </div>

            {/* Default model dropdown */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text-muted)]">
                Default model
              </label>
              <div className="relative">
                <select
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                  className="w-full h-10 px-3.5 pr-8 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
                >
                  {Array.from(new Set([ollamaModel, ...ollamaModels, 'qwen2.5:14b', 'llama3.1:8b', 'mistral-nemo:12b'].filter(Boolean))).map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)] pointer-events-none" />
              </div>
            </div>
          </div>

          {/* Bottom status & actions */}
          <div className="flex items-center justify-between pt-2">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 text-[12px] font-medium',
                ollamaOk === false
                  ? 'text-red-600 dark:text-red-400'
                  : ollamaOk === true
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-[var(--text-muted)]'
              )}
            >
              {ollamaOk === true && <Check className="h-3.5 w-3.5 stroke-[2.5]" />}
              {ollamaOk === null
                ? 'Not tested'
                : ollamaOk
                  ? `Healthy · ${ollamaLatency ?? 0}ms`
                  : 'Unreachable'}
            </span>

            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={testOllama}
                disabled={ollamaTesting}
              >
                {ollamaTesting ? 'Testing...' : 'Test connection'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                type="button"
                onClick={() => handleSave('Ollama')}
              >
                Save
              </Button>
            </div>
          </div>
        </div>

        {/* Card 2: Gemini (Cloud) */}
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 flex flex-col justify-between space-y-5 shadow-none">
          <div className="space-y-5">
            {/* Top row */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                <span className="font-bold text-[15px] text-[var(--text)]">
                  Gemini
                </span>
                <span className="text-[13px] text-[var(--text-muted)]">
                  (Cloud)
                </span>
              </div>

              {/* Default engine radio */}
              <label className="flex items-center gap-2 text-[13px] text-[var(--text)] cursor-pointer select-none">
                <input
                  type="radio"
                  name="defaultEngine"
                  checked={defaultEngine === 'gemini'}
                  onChange={() => handleDefaultEngineChange('gemini')}
                  className="h-4 w-4 text-[var(--primary)] focus:ring-[var(--ai-ring)] cursor-pointer"
                />
                <span>Default engine</span>
              </label>
            </div>

            {/* API Key */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text-muted)]">
                API Key (encrypted at rest)
              </label>
              <div className="relative flex items-center">
                <input
                  type={showGeminiKey ? 'text' : 'password'}
                  value={geminiKey}
                  onChange={(e) => setGeminiKey(e.target.value)}
                  placeholder={hasGeminiKey ? '•••••••••••••••••••• (saved in DB — enter to replace)' : 'Paste Gemini API key (or set GEMINI_API_KEY in .env)'}
                  className="w-full h-10 px-3.5 pr-16 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowGeminiKey((v) => !v)}
                  className="absolute right-2 h-7 px-2.5 text-[12px] font-medium border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--hover-subtle)] text-[var(--text)] rounded-[4px] transition-colors"
                >
                  {showGeminiKey ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            {/* Default model dropdown */}
            <div className="space-y-1.5">
              <label className="block text-[13px] font-medium text-[var(--text-muted)]">
                Default model
              </label>
              <div className="relative">
                <select
                  value={geminiModel}
                  onChange={(e) => setGeminiModel(e.target.value)}
                  className="w-full h-10 px-3.5 pr-8 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
                >
                  <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite (Fast &amp; Stable)</option>
                  <option value="gemini-3.1-flash-lite">gemini-3.1-flash-lite</option>
                  <option value="gemini-flash-lite-latest">gemini-flash-lite-latest</option>
                  <option value="gemini-3.8-flash">gemini-3.8-flash</option>
                  <option value="gemini-3.7-flash">gemini-3.7-flash</option>
                  <option value="gemini-flash-latest">gemini-flash-latest</option>
                  <option value="gemini-3.1-pro-preview">gemini-3.1-pro-preview</option>
                  <option value="gemini-pro-latest">gemini-pro-latest</option>
                  <option value="gemini-1.5-pro">gemini-1.5-pro</option>
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)] pointer-events-none" />
              </div>
            </div>
          </div>

          {/* Bottom status & actions */}
          <div className="flex items-center justify-between pt-2">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 text-[12px] font-medium',
                geminiOk === false
                  ? 'text-red-600 dark:text-red-400'
                  : geminiOk === true
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-[var(--text-muted)]'
              )}
            >
              {geminiOk === true && <Check className="h-3.5 w-3.5 stroke-[2.5]" />}
              {geminiOk === null
                ? hasGeminiKey
                  ? 'Key saved (click Test connection)'
                  : 'Not tested'
                : geminiOk
                  ? `Healthy · ${geminiLatency ?? 0}ms`
                  : 'Connection failed'}
            </span>

            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={testGemini}
                disabled={geminiTesting}
              >
                {geminiTesting ? 'Testing...' : 'Test connection'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                type="button"
                onClick={() => handleSave('Gemini')}
              >
                Save
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Row 2: AI Usage (Last 30 days) Table */}
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] overflow-hidden shadow-none">
        <div className="p-5 border-b border-[var(--border)]">
          <h2 className="text-[15px] font-semibold text-[var(--text)]">
            AI Usage (Last 30 days)
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border)] text-[11px] font-semibold text-[var(--text-muted)] uppercase tracking-wider">
                <th className="text-left py-3.5 px-6 font-semibold">PROVIDER</th>
                <th className="text-left py-3.5 px-4 font-semibold">MODEL</th>
                <th className="text-left py-3.5 px-4 font-semibold">PLAN CALLS</th>
                <th className="text-left py-3.5 px-4 font-semibold">TOTAL TOKENS</th>
                <th className="text-left py-3.5 px-4 font-semibold">SCHEMA REPAIRS / ERRORS</th>
                <th className="text-left py-3.5 px-6 font-semibold">AVG LATENCY</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {usageRows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-[var(--text-muted)] text-[13px]">
                    No AI plan generation calls recorded in the last 30 days.
                  </td>
                </tr>
              ) : (
                usageRows.map((row) => (
                  <tr key={`${row.providerKind}-${row.model}`} className="hover:bg-[var(--hover-row)] transition-colors">
                    <td className="py-3.5 px-6 font-bold text-[var(--text)]">
                      {row.providerKind === 'ollama' ? 'Ollama (Local)' : 'Gemini (Cloud)'}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text-muted)]">
                      {row.model}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text)]">
                      {row.calls}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text)]">
                      {Number(row.totalTokens || 0).toLocaleString()}
                    </td>
                    <td className="py-3.5 px-4 mono-data text-[var(--text)]">
                      {row.errors}
                    </td>
                    <td className="py-3.5 px-6 mono-data text-[var(--text)]">
                      {row.avgLatencyMs ? `${(row.avgLatencyMs / 1000).toFixed(2)}s` : '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
