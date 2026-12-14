// Diagnostics page — system status + log viewer

import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Card, CardContent } from '@/components/ui/card'
import { getSetting } from '@/services/store'
import { loadGgufDiagnostics } from '@/services/localDiagnostics'
import { loadRuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { getRuntimeEvents, type RuntimeEvent } from '@/services/debugLog'
import { getWorkMode } from '@/services/transcription'
import { FolderOpen, RefreshCw, CheckCircle2, XCircle, MinusCircle, CircleSlash, Info, HelpCircle, ChevronDown } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { buildAiProviderConfig, providerLabel } from '@/services/settings/aiProviderCatalog'
import { describeAsrMissing, effectiveAsrCredentials, findAsrProvider, type AsrProfile } from '@/services/settings/asrProviderCatalog'
import { loadActiveAsrProfile } from '@/services/settings/asrProfileStore'
import { getSpeechInputLanguage } from '@/services/speechInputLanguage'
import { testAsrConnection } from '@/services/diagnostics'
import DiagnosticsReportPanel from './DiagnosticsReportPanel'
import { t } from '@/i18n'
import { useLocale } from '@/i18n/useT'
import { formatClockTime } from '@/lib/timeFormat'
import { describeProviderError } from '@/lib/errorMessages'

type HealthStatus = 'ok' | 'error' | 'unknown' | 'disabled'

interface HealthItem {
  id: 'workMode' | 'asr' | 'localEngine' | 'compute' | 'ai'
  label: string
  status: HealthStatus
  detail: string
  /** Provider's original reason, shown below the readable headline; absent when there is none. */
  rawDetail?: string
}

export async function checkCloudAsrHealth(profile: AsrProfile | null): Promise<HealthItem> {
  if (!profile) {
    return { id: 'asr', label: t('diagnostics.health.asr'), status: 'error', detail: t('diagnostics.notConfiguredProvider') }
  }

  const provider = findAsrProvider(profile.provider)
  const model = provider?.models || provider?.customEndpoint ? profile.model : provider?.model
  const displayName = provider ? `${provider.label} (${model})` : profile.provider
  if (provider?.customEndpoint) {
    const missing = describeAsrMissing(profile)
    return {
      id: 'asr',
      label: t('diagnostics.health.asr'),
      status: missing ? 'error' : 'unknown',
      detail: missing ? `${displayName} — ${missing}` : t('diagnostics.asrManualOnly'),
    }
  }
  if (!effectiveAsrCredentials(profile).apiKey) {
    return { id: 'asr', label: t('diagnostics.health.asr'), status: 'error', detail: t('diagnostics.missingKey', { provider: displayName }) }
  }

  if (provider?.manualTestOnly) {
    return { id: 'asr', label: t('diagnostics.health.asr'), status: 'unknown', detail: t('diagnostics.asrManualOnly') }
  }

  try {
    const result = await testAsrConnection(profile, await getSpeechInputLanguage())
    if (result.ok) {
      return { id: 'asr', label: t('diagnostics.health.asr'), status: 'ok', detail: displayName }
    }
    const friendly = describeProviderError(result.message)
    return {
      id: 'asr',
      label: t('diagnostics.health.asr'),
      status: 'error',
      detail: `${displayName} — ${friendly.message}`,
      rawDetail: friendly.detail || undefined,
    }
  } catch (err) {
    const friendly = describeProviderError(err)
    return {
      id: 'asr',
      label: t('diagnostics.health.asr'),
      status: 'error',
      detail: `${displayName} — ${friendly.message}`,
      rawDetail: friendly.detail || undefined,
    }
  }
}

function StatusIcon({ status }: { status: HealthStatus }) {
  if (status === 'ok') return <CheckCircle2 className="h-4 w-4 text-green-500" />
  if (status === 'error') return <XCircle className="h-4 w-4 text-red-500" />
  // Disabled: gray "off" icon, deliberately distinct from "healthy (green check)" and "failed (red cross)"
  if (status === 'disabled') return <CircleSlash className="h-4 w-4 text-muted-foreground/50" />
  return <MinusCircle className="h-4 w-4 text-muted-foreground/50" />
}

function levelColor(level: string) {
  if (level === 'error') return 'text-red-500'
  if (level === 'warn') return 'text-amber-500'
  return 'text-muted-foreground'
}

function levelBg(level: string) {
  if (level === 'error') return 'bg-red-500/10 border-red-500/20'
  if (level === 'warn') return 'bg-amber-500/10 border-amber-500/20'
  return 'bg-muted/30 border-border'
}

type LogFilter = 'errors' | 'warnings' | 'all'

export default function DiagnosticsPage() {
  const locale = useLocale()
  const [health, setHealth] = useState<HealthItem[]>([])
  const [checking, setChecking] = useState(false)
  const [events, setEvents] = useState<RuntimeEvent[]>([])
  const [logFilter, setLogFilter] = useState<LogFilter>('errors')
  const [logContent, setLogContent] = useState('')
  const [showFileLog, setShowFileLog] = useState(true)
  const [openFaq, setOpenFaq] = useState<number | null>(0)

  // When AI cleanup is off, show a gentle hint (AI-dependent features will not take effect)
  const aiProofreadDisabled = health.some((item) => item.id === 'ai' && item.status === 'disabled')

  const faqItems: { q: string; answer: React.ReactNode }[] = [{
    q: t('diagnostics.faq.insertQuestion'),
    answer: (
      <ol className="list-decimal space-y-1.5 pl-5">
        <li>{t('diagnostics.faq.insert1')}</li>
        <li>{t('diagnostics.faq.insert2')}</li>
        <li>{t('diagnostics.faq.insert3')}</li>
      </ol>
    ),
  }]

  useEffect(() => {
    void doHealthCheck()
    setEvents(getRuntimeEvents())
    void loadFileLog()
  }, [locale])

  async function doHealthCheck() {
    setChecking(true)
    await runHealthCheck()
    setChecking(false)
  }

  async function handleRefresh() {
    setChecking(true)
    setEvents(getRuntimeEvents())
    await runHealthCheck()
    setChecking(false)
  }

  async function runHealthCheck() {
    const items: HealthItem[] = []
    const workMode = getWorkMode()
    items.push({
      id: 'workMode',
      label: t('diagnostics.health.workMode'),
      status: 'ok',
      detail: t(workMode === 'server' ? 'diagnostics.mode.server' : workMode === 'cloud_api' ? 'diagnostics.mode.cloud' : 'diagnostics.mode.local'),
    })

    // ASR check
    if (workMode === 'cloud_api') {
      const profile = await loadActiveAsrProfile()
      items.push(await checkCloudAsrHealth(profile))
    } else if (workMode === 'local') {
      const modelId = await getSetting<string>('localAsr.modelId')
      items.push({ id: 'asr', label: t('diagnostics.health.asr'), status: modelId ? 'ok' : 'error', detail: modelId || t('diagnostics.noModel') })
      // Live local engine state: the backend actually bound (to confirm the GPU is in use) and the process memory (the real footprint of the resident model).
      try {
        const d = await loadGgufDiagnostics()
        items.push({
          id: 'localEngine',
          label: t('diagnostics.health.localEngine'),
          status: 'ok',
          detail: t('diagnostics.localEngineDetail', {
            backend: d.loading_model
              ? t('diagnostics.loadingModel', { model: d.loading_model })
              : d.current_backend ?? t('diagnostics.modelUnloaded'),
            memory: d.process_memory_mb,
            version: d.native_version,
          }),
        })
        items.push({
          id: 'compute',
          label: t('diagnostics.health.compute'),
          status: d.devices.length > 0 ? 'ok' : 'error',
          detail: d.devices.length > 0
            ? d.devices.map((dev) => t('diagnostics.deviceDetail', {
              name: dev.name,
              kind: dev.kind,
              memory: dev.memory_mb > 0
                ? t('diagnostics.deviceMemory', { memory: (dev.memory_mb / 1024).toFixed(0) })
                : '',
            })).join(t('diagnostics.deviceSeparator'))
            : t('diagnostics.noCompute'),
        })
      } catch (err) {
        items.push({ id: 'localEngine', label: t('diagnostics.health.localEngine'), status: 'error', detail: String(err) })
      }
    } else {
      items.push({ id: 'asr', label: t('diagnostics.health.asr'), status: 'ok', detail: t('diagnostics.fromServer') })
    }

    // AI check: every mode first looks at the "AI cleanup" master switch. When it is off,
    // the app runs in fast mode without AI and must show "disabled" for server/cloud API/local
    // alike. Server mode used to skip this check and always show "provided by server", so
    // turning AI cleanup off was invisible on the diagnostics page.
    const aiEnabled = await getSetting<boolean>('aiEnabled')
    if (!aiEnabled) {
      items.push({ id: 'ai', label: t('diagnostics.health.ai'), status: 'disabled', detail: t('diagnostics.aiDisabled') })
    } else if (workMode === 'server') {
      items.push({ id: 'ai', label: t('diagnostics.health.ai'), status: 'ok', detail: t('diagnostics.fromServer') })
    } else {
      const ai = await loadRuntimeAiConfig()
      const aiProvider = ai.provider
      // Provider display names have a single source of truth (aiProviderCatalog). This used
      // to have a separate AI_DISPLAY table, which was missing Xiaomi MiMo and spelled Ollama
      // differently from the settings page.
      const displayName = aiProvider ? providerLabel(aiProvider) : ''

      if (!aiProvider || (!ai.apiKey && aiProvider !== 'ollama') || !ai.apiUrl) {
        items.push({ id: 'ai', label: t('diagnostics.health.ai'), status: 'error', detail: t('diagnostics.incomplete') })
      } else {
        // Actually test connectivity
        try {
          const result = await invoke<{ ok: boolean; message: string }>('test_ai_connection', {
            config: buildAiProviderConfig(ai),
          })
          if (result.ok) {
            items.push({ id: 'ai', label: t('diagnostics.health.ai'), status: 'ok', detail: t('diagnostics.providerModel', { provider: displayName, model: ai.model }) })
          } else {
            const friendly = describeProviderError(result.message)
            items.push({
              id: 'ai',
              label: t('diagnostics.health.ai'),
              status: 'error',
              detail: `${displayName} — ${friendly.message}`,
              rawDetail: friendly.detail || undefined,
            })
          }
        } catch (err) {
          const friendly = describeProviderError(err)
          items.push({
            id: 'ai',
            label: t('diagnostics.health.ai'),
            status: 'error',
            detail: `${displayName} — ${friendly.message}`,
            rawDetail: friendly.detail || undefined,
          })
        }
      }
    }

    setHealth(items)
  }

  function filteredEvents() {
    if (logFilter === 'errors') return events.filter((e) => e.level === 'error')
    if (logFilter === 'warnings') return events.filter((e) => e.level === 'error' || e.level === 'warn')
    return events
  }

  async function loadFileLog() {
    try {
      const content = await invoke<string | null>('read_log_file', { logType: 'current' })
      if (!content) {
        setLogContent(t('diagnostics.fileEmpty'))
      } else {
        // Newest log lines first
        const lines = content.split('\n').filter(Boolean)
        setLogContent(lines.reverse().join('\n'))
      }
      setShowFileLog(true)
    } catch (err) {
      setLogContent(t('diagnostics.readFailed', { message: String(err) }))
      setShowFileLog(true)
    }
  }

  async function openLogFolder() {
    try { await invoke('open_log_folder') } catch { /* ignore */ }
  }

  const filterTabs: { value: LogFilter; label: string; count: number }[] = [
    { value: 'errors', label: t('diagnostics.errors'), count: events.filter((e) => e.level === 'error').length },
    { value: 'warnings', label: t('diagnostics.warnings'), count: events.filter((e) => e.level === 'error' || e.level === 'warn').length },
    { value: 'all', label: t('diagnostics.all'), count: events.length },
  ]

  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="mb-6 text-2xl font-bold">{t('diagnostics.title')}</h1>

      <div className="space-y-6">
        {/* System status */}
        <Card>
          <CardContent className="p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-semibold">{t('diagnostics.systemStatus')}</h2>
              <Tooltip content={checking ? t('diagnostics.checking') : t('diagnostics.refreshStatus')}>
                <button
                  onClick={() => void handleRefresh()}
                  disabled={checking}
                  className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={`h-4 w-4 ${checking ? 'animate-spin' : ''}`} />
                </button>
              </Tooltip>
            </div>
            <div className="space-y-2">
              {health.map((item) => (
                <div key={item.id} className="flex items-center gap-3 rounded-md border px-3 py-2">
                  <StatusIcon status={item.status} />
                  <span className="text-sm font-medium">{item.label}</span>
                  <span className="ml-auto min-w-0 text-right text-sm text-muted-foreground">
                    {item.detail}
                    {item.rawDetail && <span className="block break-words text-xs">{item.rawDetail}</span>}
                  </span>
                </div>
              ))}
            </div>
            {aiProofreadDisabled && (
              <div className="mt-3 flex items-start gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{t('diagnostics.aiDisabledHint')}</span>
              </div>
            )}
          </CardContent>
        </Card>

        {/* FAQ */}
        <Card>
          <CardContent className="p-6">
            <div className="mb-4 flex items-center gap-2">
              <HelpCircle className="h-4 w-4 text-muted-foreground" />
              <h2 className="text-lg font-semibold">{t('diagnostics.faqTitle')}</h2>
            </div>
            <div className="space-y-2">
              {faqItems.map((item, i) => {
                const open = openFaq === i
                return (
                  <div key={i} className="overflow-hidden rounded-md border">
                    <button
                      type="button"
                      onClick={() => setOpenFaq(open ? null : i)}
                      className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm font-medium transition-colors hover:bg-accent"
                    >
                      <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${open ? '' : '-rotate-90'}`} />
                      <span className="flex-1">{item.q}</span>
                    </button>
                    {open && (
                      <div className="border-t px-4 py-3 text-xs leading-relaxed text-muted-foreground">
                        {item.answer}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </CardContent>
        </Card>

        {/* Runtime log */}
        <Card>
          <CardContent className="p-6">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-lg font-semibold">{t('diagnostics.runtimeLog')}</h2>
              <div className="flex items-center gap-1.5">
                {filterTabs.map((tab) => (
                  <button
                    key={tab.value}
                    onClick={() => setLogFilter(tab.value)}
                    className={`rounded-md px-2.5 py-1 text-xs transition-colors ${logFilter === tab.value
                      ? 'bg-primary/10 text-primary'
                      : 'text-muted-foreground hover:text-foreground'
                      }`}
                  >
                    {tab.label}{tab.count > 0 ? ` (${tab.count})` : ''}
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-64 min-h-[3rem] space-y-1 overflow-y-auto">
              {filteredEvents().length === 0 ? (
                <div className="flex h-12 items-center justify-center text-sm text-muted-foreground/50">
                  {t(logFilter === 'errors' ? 'diagnostics.noErrors' : logFilter === 'warnings' ? 'diagnostics.noWarnings' : 'diagnostics.noLogs')}
                </div>
              ) : (
                filteredEvents().map((event, i) => (
                  <div key={`${event.time}-${i}`} className={`rounded border px-3 py-1.5 text-xs ${levelBg(event.level)}`}>
                    <div className="flex items-center gap-2">
                      <span className="shrink-0 text-muted-foreground/60">{formatClockTime(event.time)}</span>
                      <span className={`shrink-0 font-medium uppercase ${levelColor(event.level)}`}>{event.level}</span>
                      <span className="shrink-0 text-muted-foreground">[{event.source}]</span>
                      <span className="min-w-0 flex-1 truncate">{event.message}</span>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Bottom action bar */}
            <div className="mt-3 flex items-center justify-between border-t border-border pt-3">
              <span className="text-xs text-muted-foreground/50">{t('diagnostics.recentLog')}</span>
              <div className="flex items-center gap-0.5">
                <Tooltip content={t('diagnostics.refreshLog')}>
                  <button
                    onClick={() => void loadFileLog()}
                    className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
                <Tooltip content={t('diagnostics.openLogFolder')}>
                  <button
                    onClick={() => void openLogFolder()}
                    className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              </div>
            </div>

            {showFileLog && (
              <pre className="mt-3 max-h-48 overflow-auto rounded-md bg-muted/30 p-3 text-xs leading-5 text-muted-foreground">
                {logContent}
              </pre>
            )}
          </CardContent>
        </Card>

        {/* Diagnostic report (available in all modes) */}
        <DiagnosticsReportPanel embedded />
      </div>
    </div>
  )
}
