'use client'

import React, { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { useAuthStore } from '@/stores/auth.store'
import { SettingsNav } from '@/components/layout/SettingsNav'
import { ChevronDown, Plus, RefreshCw, Trash2, X, ArrowUp } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { apiClient } from '@/lib/apiClient'
import type { AiProviderSummary, GeminiUsageSummary, ProviderKeySummary } from '@testing-agent/shared'

interface DraftBackupKey {
  tempId: string
  value: string
  show: boolean
}

const DEFAULT_OLLAMA_FALLBACK_MODELS = [
  'qwen2.5:14b',
  'qwen2.5:7b',
  'llama3.1:8b',
  'mistral:7b',
]

const DEFAULT_GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
]

function formatCompactTokens(tokens: number): string {
  if (!tokens || tokens <= 0) return '0'
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}K`
  }
  return String(tokens)
}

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
      router.replace('/dashboard')
    }
  }, [user, router])

  const [defaultEngine, setDefaultEngine] = useState<'ollama' | 'gemini'>('gemini')

  // Gemini state
  const [geminiModel, setGeminiModel] = useState('gemini-3.5-flash-lite')
  const [geminiModels, setGeminiModels] = useState<string[]>([])
  const [geminiModelsSource, setGeminiModelsSource] = useState<'live' | 'fallback' | 'unconfigured'>('unconfigured')
  const [geminiModelsLoading, setGeminiModelsLoading] = useState(false)
  const [savedKeys, setSavedKeys] = useState<ProviderKeySummary[]>([])
  const [hasEnvFallback, setHasEnvFallback] = useState(false)
  const [geminiUsage, setGeminiUsage] = useState<GeminiUsageSummary>({
    dateKey: '',
    totalRequests: 0,
    dailyRequestLimit: 2000,
    totalTokens: 0,
    resetsAt: '',
  })
  const [editingMainKey, setEditingMainKey] = useState(false)
  const [mainKeyInput, setMainKeyInput] = useState('')
  const [showMainKeyInput, setShowMainKeyInput] = useState(false)
  const [draftBackupKeys, setDraftBackupKeys] = useState<DraftBackupKey[]>([])
  const [removedKeyIds, setRemovedKeyIds] = useState<string[]>([])
  const [geminiSaving, setGeminiSaving] = useState(false)
  const [geminiTesting, setGeminiTesting] = useState(false)
  const [geminiOk, setGeminiOk] = useState<boolean | null>(null)
  const [geminiTestDetail, setGeminiTestDetail] = useState<string | null>(null)

  // Ollama state
  const [ollamaUrl, setOllamaUrl] = useState('http://127.0.0.1:11434')
  const [ollamaModel, setOllamaModel] = useState('qwen2.5:14b')
  const [ollamaModels, setOllamaModels] = useState<string[]>([])
  const [ollamaModelsLoaded, setOllamaModelsLoaded] = useState(false)
  const [ollamaModelsLoading, setOllamaModelsLoading] = useState(false)
  const [ollamaSaving, setOllamaSaving] = useState(false)
  const [ollamaOk, setOllamaOk] = useState<boolean | null>(null)

  const applyGeminiProvider = useCallback((gm: AiProviderSummary) => {
    if (gm.defaultModel) setGeminiModel(gm.defaultModel)
    setSavedKeys(Array.isArray(gm.keys) ? gm.keys : [])
    setHasEnvFallback(Boolean(gm.hasEnvFallback))
    if (gm.usage) setGeminiUsage(gm.usage)
    if (gm.isDefault) setDefaultEngine('gemini')
  }, [])

  const refreshGeminiModels = useCallback(async (quiet = true) => {
    setGeminiModelsLoading(true)
    try {
      const res = await apiClient.getGeminiModels()
      const list = Array.isArray(res?.models) ? res.models : []
      setGeminiModels(list)
      setGeminiModelsSource(res?.source || 'fallback')
      if (!quiet) {
        if (res?.source === 'live') {
          toast.success(`Loaded ${list.length} supported Gemini model${list.length === 1 ? '' : 's'}`)
        } else if (res?.source === 'unconfigured') {
          toast.info('Add a Gemini API key to load supported models')
        } else {
          toast.warning('Could not reach Gemini API; showing default models')
        }
      }
    } catch {
      setGeminiModelsSource('fallback')
      if (!quiet) toast.error('Failed to load Gemini models')
    } finally {
      setGeminiModelsLoading(false)
    }
  }, [])

  const refreshOllamaModels = useCallback(async (targetUrl?: string, quiet = true) => {
    setOllamaModelsLoading(true)
    try {
      const models = await apiClient.getOllamaModels(targetUrl)
      const list = Array.isArray(models) ? models.filter(Boolean) : []
      setOllamaModels(list)
      setOllamaModelsLoaded(true)
      setOllamaOk(list.length > 0 ? true : null)
      if (!quiet) {
        if (list.length > 0) {
          toast.success(`Found ${list.length} installed Ollama model${list.length === 1 ? '' : 's'}`)
        } else {
          toast.warning('No models returned from Ollama server')
        }
      }
    } catch {
      setOllamaModelsLoaded(true)
      setOllamaOk(false)
      if (!quiet) toast.error('Failed to connect to Ollama server')
    } finally {
      setOllamaModelsLoading(false)
    }
  }, [])

  useEffect(() => {
    apiClient
      .getProviders()
      .then((list) => {
        const ol = list.find((p) => p.kind === 'ollama')
        const gm = list.find((p) => p.kind === 'gemini')
        if (ol) {
          if (ol.baseUrl) setOllamaUrl(ol.baseUrl)
          if (ol.defaultModel) setOllamaModel(ol.defaultModel)
          if (ol.isDefault) setDefaultEngine('ollama')
        }
        if (gm) {
          applyGeminiProvider(gm)
        }
      })
      .catch(() => {})

    void refreshGeminiModels(true)
    void refreshOllamaModels(undefined, true)
  }, [applyGeminiProvider, refreshGeminiModels, refreshOllamaModels])

  async function handleDefaultEngineChange(kind: 'ollama' | 'gemini') {
    setDefaultEngine(kind)
    try {
      await apiClient.updateProvider(kind, { isDefault: true })
      toast.success(`${kind === 'ollama' ? 'Ollama' : 'Gemini'} set as default engine`)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to update default engine')
    }
  }

  async function handleTestGemini() {
    setGeminiTesting(true)
    try {
      const res = await apiClient.testProvider('gemini')
      setGeminiOk(res.ok)
      setGeminiTestDetail(res.detail || null)
      if (res.ok) toast.success(`${res.detail || 'Gemini API connected'} (${res.latencyMs}ms)`)
      else toast.error(`Gemini check failed: ${res.detail || 'Invalid or missing key'}`)
    } catch (err: any) {
      setGeminiOk(false)
      toast.error(err?.message || 'Gemini test failed')
    } finally {
      setGeminiTesting(false)
    }
  }

  async function handlePromoteKey(keyId: string) {
    setGeminiSaving(true)
    try {
      const updated = await apiClient.updateProvider('gemini', { promoteKeyId: keyId })
      applyGeminiProvider(updated)
      toast.success('Promoted backup key to Main')
      void refreshGeminiModels(true)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to promote key')
    } finally {
      setGeminiSaving(false)
    }
  }

  async function handleSaveGemini() {
    const newBackups = draftBackupKeys.map((d) => d.value.trim()).filter(Boolean)
    const trimmedMain = mainKeyInput.trim()

    setGeminiSaving(true)
    try {
      const updated = await apiClient.updateProvider('gemini', {
        defaultModel: geminiModel,
        isDefault: defaultEngine === 'gemini',
        ...(trimmedMain ? { mainKey: trimmedMain } : {}),
        ...(newBackups.length > 0 ? { addBackupKeys: newBackups } : {}),
        ...(removedKeyIds.length > 0 ? { removeKeyIds: removedKeyIds } : {}),
      })
      applyGeminiProvider(updated)
      setMainKeyInput('')
      setEditingMainKey(false)
      setShowMainKeyInput(false)
      setDraftBackupKeys([])
      setRemovedKeyIds([])
      setGeminiOk(null)
      setGeminiTestDetail(null)
      toast.success('Saved Gemini configuration')
      await refreshGeminiModels(true)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save Gemini configuration')
    } finally {
      setGeminiSaving(false)
    }
  }

  async function handleSaveOllama() {
    setOllamaSaving(true)
    try {
      await apiClient.updateProvider('ollama', {
        baseUrl: ollamaUrl.trim(),
        defaultModel: ollamaModel,
        isDefault: defaultEngine === 'ollama',
      })
      toast.success('Saved Ollama configuration')
      await refreshOllamaModels(ollamaUrl.trim(), true)
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save Ollama configuration')
    } finally {
      setOllamaSaving(false)
    }
  }

  const activeSavedKeys = savedKeys.filter((k) => !removedKeyIds.includes(k.id))
  const hasMainSaved = activeSavedKeys.length > 0
  const showMainInputRow = !hasMainSaved || editingMainKey

  const geminiOptions = Array.from(
    new Set(
      [
        geminiModel,
        ...(geminiModels.length > 0 ? geminiModels : DEFAULT_GEMINI_FALLBACK_MODELS),
      ].filter(Boolean)
    )
  )

  const ollamaOptions = Array.from(
    new Set(
      [
        ollamaModel,
        ...(ollamaModels.length > 0 ? ollamaModels : DEFAULT_OLLAMA_FALLBACK_MODELS),
      ].filter(Boolean)
    )
  )

  const usagePct =
    geminiUsage.dailyRequestLimit > 0
      ? Math.min(100, Math.round((geminiUsage.totalRequests / geminiUsage.dailyRequestLimit) * 100))
      : 0

  const hasGeminiUnsavedChanges =
    Boolean(mainKeyInput.trim()) ||
    draftBackupKeys.some((d) => Boolean(d.value.trim())) ||
    removedKeyIds.length > 0

  return (
    <div className="space-y-6 animate-enter">
      {/* Shared Header */}
      <SettingsNav />

      {/* Dual Provider Cards side-by-side */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
        {/* Card 1: Gemini (Cloud) */}
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 flex flex-col justify-between space-y-5 shadow-none">
          <div className="space-y-5">
            {/* Top row */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 rounded-full ${
                    geminiOk === false
                      ? 'bg-rose-500'
                      : hasMainSaved || hasEnvFallback
                        ? 'bg-emerald-500'
                        : 'bg-amber-400'
                  }`}
                />
                <span className="font-bold text-[15px] text-[var(--text)]">Gemini</span>
                <span className="text-[13px] text-[var(--text-muted)]">(Cloud)</span>
              </div>

              <label className="flex items-center gap-2 text-[13px] text-[var(--text)] cursor-pointer select-none">
                <input
                  type="radio"
                  name="defaultEngine"
                  checked={defaultEngine === 'gemini'}
                  onChange={() => handleDefaultEngineChange('gemini')}
                  className="h-4 w-4 accent-[var(--primary)] text-[var(--primary)] focus:ring-[var(--ai-ring)] cursor-pointer"
                />
                <span>Default engine</span>
              </label>
            </div>

            {/* Today's usage box */}
            <div className="rounded-lg bg-[var(--surface-elevated)] border border-[var(--border)]/70 p-4 space-y-2.5">
              <div className="flex items-center justify-between text-[13px]">
                <span className="font-medium text-[var(--text-muted)]">Today&apos;s usage</span>
                <span className="mono-data text-[var(--text-muted)]">
                  <strong className="font-bold text-[var(--text)]">
                    {geminiUsage.totalRequests.toLocaleString()}
                  </strong>{' '}
                  / {geminiUsage.dailyRequestLimit.toLocaleString()} requests
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-[var(--track-bg)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-[var(--primary)] transition-all duration-300"
                  style={{ width: `${usagePct}%` }}
                />
              </div>
              <div className="text-[12px] text-[var(--text-muted)]">
                {formatCompactTokens(geminiUsage.totalTokens)} tokens used · resets at midnight
              </div>
            </div>

            {/* API Keys Section */}
            <div className="space-y-2.5">
              <div>
                <div className="text-[13px] font-semibold text-[var(--text)]">API keys</div>
                <p className="text-[12px] text-[var(--text-muted)] mt-0.5">
                  If the main key hits its limit, the backup keys are used in order.
                </p>
              </div>

              {/* Saved Key Rows */}
              {activeSavedKeys.length > 0 && (
                <div className="space-y-2">
                  {activeSavedKeys.map((keyItem, idx) => {
                    const isMain = idx === 0
                    return (
                      <div
                        key={keyItem.id}
                        className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-lg border border-[var(--border)] bg-[var(--surface)]"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span
                            className={
                              isMain
                                ? 'shrink-0 px-2 py-0.5 rounded text-[11px] font-semibold bg-[var(--primary-tint)] text-[var(--primary)]'
                                : 'shrink-0 px-2 py-0.5 rounded text-[11px] font-medium bg-[var(--surface-elevated)] text-[var(--text-muted)]'
                            }
                          >
                            {isMain ? 'Main' : `Backup ${idx}`}
                          </span>
                          <span className="mono-data text-[13px] text-[var(--text)] truncate">
                            {keyItem.maskedKey}
                          </span>
                          {keyItem.rateLimitedToday && (
                            <span
                              className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[var(--warning-tint)] text-[var(--warning)]"
                              title={keyItem.lastError || 'Hit rate limit today'}
                            >
                              Limit hit
                            </span>
                          )}
                          {!keyItem.rateLimitedToday && keyItem.lastError && (
                            <span
                              className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[var(--danger-tint)] text-[var(--danger)]"
                              title={keyItem.lastError}
                            >
                              Error
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2.5 shrink-0">
                          <span className="text-[12px] text-[var(--text-muted)] mono-data">
                            {keyItem.usedToday.toLocaleString()} used today
                          </span>

                          {isMain ? (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingMainKey((v) => !v)
                                setMainKeyInput('')
                              }}
                              className="text-[11px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                            >
                              {editingMainKey ? 'Cancel' : 'Replace'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handlePromoteKey(keyItem.id)}
                              disabled={geminiSaving}
                              title="Make this the Main key"
                              className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--primary)] hover:bg-[var(--hover-subtle)] transition-colors cursor-pointer"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => setRemovedKeyIds((prev) => [...prev, keyItem.id])}
                            title="Remove key (applied on Save)"
                            className="p-1 rounded text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-tint)] transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* Main Key Input (if none saved or replacing main) */}
              {showMainInputRow && (
                <div className="flex items-center gap-2">
                  <div className="relative flex-1 flex items-center">
                    <span className="absolute left-3 px-2 py-0.5 rounded text-[11px] font-semibold bg-[var(--primary-tint)] text-[var(--primary)] pointer-events-none">
                      Main
                    </span>
                    <input
                      type={showMainKeyInput ? 'text' : 'password'}
                      value={mainKeyInput}
                      onChange={(e) => setMainKeyInput(e.target.value)}
                      placeholder={
                        hasMainSaved
                          ? 'Paste replacement Main API key...'
                          : 'Paste your Main Gemini API key...'
                      }
                      className="w-full h-10 pl-16 pr-16 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() => setShowMainKeyInput((v) => !v)}
                      className="absolute right-2 h-7 px-2.5 text-[12px] font-medium border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--hover-subtle)] text-[var(--text)] rounded-[4px] transition-colors cursor-pointer"
                    >
                      {showMainKeyInput ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </div>
              )}

              {!hasMainSaved && hasEnvFallback && (
                <p className="text-[11px] text-[var(--text-muted)]">
                  Server <code className="mono-data">GEMINI_API_KEY</code> env fallback is active. Save a key here to enable backup rotation in Settings.
                </p>
              )}

              {/* Draft Backup Key Inputs */}
              {draftBackupKeys.map((draft, idx) => (
                <div key={draft.tempId} className="flex items-center gap-2">
                  <div className="relative flex-1 flex items-center">
                    <span className="absolute left-3 px-2 py-0.5 rounded text-[11px] font-medium bg-[var(--surface-elevated)] text-[var(--text-muted)] pointer-events-none">
                      Backup {Math.max(1, activeSavedKeys.length) + idx}
                    </span>
                    <input
                      type={draft.show ? 'text' : 'password'}
                      value={draft.value}
                      onChange={(e) =>
                        setDraftBackupKeys((prev) =>
                          prev.map((d) => (d.tempId === draft.tempId ? { ...d, value: e.target.value } : d))
                        )
                      }
                      placeholder="Paste backup Gemini API key..."
                      className="w-full h-10 pl-24 pr-16 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-hover)] transition-colors"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setDraftBackupKeys((prev) =>
                          prev.map((d) => (d.tempId === draft.tempId ? { ...d, show: !d.show } : d))
                        )
                      }
                      className="absolute right-2 h-7 px-2.5 text-[12px] font-medium border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--hover-subtle)] text-[var(--text)] rounded-[4px] transition-colors cursor-pointer"
                    >
                      {draft.show ? 'Hide' : 'Show'}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftBackupKeys((prev) => prev.filter((d) => d.tempId !== draft.tempId))
                    }
                    title="Discard draft key"
                    className="p-2 rounded-lg border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-tint)] transition-colors cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}

              {/* + Add backup key */}
              <div className="pt-0.5">
                <button
                  type="button"
                  onClick={() =>
                    setDraftBackupKeys((prev) => [
                      ...prev,
                      { tempId: `draft-${Date.now()}-${prev.length}`, value: '', show: false },
                    ])
                  }
                  className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--primary)] hover:underline cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add backup key</span>
                </button>
              </div>
            </div>

            {/* Default model dropdown */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="block text-[13px] font-medium text-[var(--text-muted)]">
                  Default model
                </label>
                <button
                  type="button"
                  onClick={() => refreshGeminiModels(false)}
                  disabled={geminiModelsLoading}
                  className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--primary)] hover:underline disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${geminiModelsLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh models</span>
                </button>
              </div>
              <div className="relative">
                <select
                  value={geminiModel}
                  onChange={(e) => setGeminiModel(e.target.value)}
                  className="w-full h-10 px-3.5 pr-8 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
                >
                  {geminiOptions.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)] pointer-events-none" />
              </div>
              <p className="text-[12px] text-[var(--text-muted)]">
                {geminiModelsLoading
                  ? 'Checking supported models with your keys...'
                  : geminiModelsSource === 'live'
                    ? `${geminiModels.length} model${geminiModels.length === 1 ? '' : 's'} available with your keys`
                    : geminiModelsSource === 'unconfigured'
                      ? 'Add an API key to load supported models'
                      : `${geminiOptions.length} fallback models shown (live API check unavailable)`}
              </p>
            </div>
          </div>

          {/* Bottom status & actions */}
          <div className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-3 min-w-0">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                loading={geminiTesting}
                onClick={handleTestGemini}
              >
                Test keys
              </Button>
              {geminiTestDetail && (
                <span className="text-[12px] text-[var(--text-muted)] truncate">
                  {geminiTestDetail}
                </span>
              )}
              {!geminiTestDetail && hasGeminiUnsavedChanges && (
                <span className="text-[12px] font-medium text-[var(--warning)]">
                  Unsaved changes
                </span>
              )}
            </div>

            <Button
              variant="primary"
              size="sm"
              type="button"
              loading={geminiSaving}
              onClick={handleSaveGemini}
            >
              Save
            </Button>
          </div>
        </div>

        {/* Card 2: Ollama (Local) */}
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-6 flex flex-col justify-between space-y-5 shadow-none">
          <div className="space-y-5">
            {/* Top row */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 rounded-full ${
                    ollamaOk === false ? 'bg-amber-400' : 'bg-emerald-500'
                  }`}
                />
                <span className="font-bold text-[15px] text-[var(--text)]">Ollama</span>
                <span className="text-[13px] text-[var(--text-muted)]">(Local)</span>
              </div>

              <label className="flex items-center gap-2 text-[13px] text-[var(--text)] cursor-pointer select-none">
                <input
                  type="radio"
                  name="defaultEngine"
                  checked={defaultEngine === 'ollama'}
                  onChange={() => handleDefaultEngineChange('ollama')}
                  className="h-4 w-4 accent-[var(--primary)] text-[var(--primary)] focus:ring-[var(--ai-ring)] cursor-pointer"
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
              <div className="flex items-center justify-between">
                <label className="block text-[13px] font-medium text-[var(--text-muted)]">
                  Default model
                </label>
                <button
                  type="button"
                  onClick={() => refreshOllamaModels(ollamaUrl, false)}
                  disabled={ollamaModelsLoading}
                  className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--primary)] hover:underline disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${ollamaModelsLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh models</span>
                </button>
              </div>
              <div className="relative">
                <select
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                  className="w-full h-10 px-3.5 pr-8 text-[13px] rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] focus:outline-none focus:border-[var(--border-hover)] appearance-none cursor-pointer transition-colors"
                >
                  {ollamaOptions.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--text-muted)] pointer-events-none" />
              </div>
              <p className="text-[12px] text-[var(--text-muted)]">
                {ollamaModelsLoading
                  ? 'Checking models installed on this server...'
                  : ollamaModels.length > 0
                    ? `${ollamaModels.length} model${ollamaModels.length === 1 ? '' : 's'} installed on this server`
                    : ollamaModelsLoaded
                      ? 'Server offline or no models installed — click Refresh models'
                      : 'Checking server models...'}
              </p>
            </div>
          </div>

          {/* Bottom actions */}
          <div className="flex items-center justify-end pt-2">
            <Button
              variant="primary"
              size="sm"
              type="button"
              loading={ollamaSaving}
              onClick={handleSaveOllama}
            >
              Save
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
