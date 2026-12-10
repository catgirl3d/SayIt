import * as bridge from './bridge'
import { getSetting, setSetting } from './store'
import { getSpeechInputLanguage, normalizeSpeechInputLanguage, type SpeechInputLanguage } from './speechInputLanguage'
import { checkLocalModelInstalled, getSelectedLocalModelId, type LocalModelIpc } from './localModelStatus'
import { loadAsrProfiles } from '@/services/settings/asrProfileStore'
import {
  buildAsrProviderConfig,
  describeAsrMissing,
  findAsrProvider,
  supportsBatchAsr,
  type AsrProviderConfig,
  type AsrProfile,
} from '@/services/settings/asrProviderCatalog'
import { isLiveOnlyAsrProvider } from '@/lib/asrModels'
import { t } from '@/i18n'
import { localModelDisplayName } from '@/i18n/displayNames'
import { releaseFileTranscription, reserveFileTranscription, setFileTranscriptionAdmissionReady } from './recorder'

export type FilePhase =
  | 'checking'
  | 'preparing'
  | 'loading'
  | 'transcribing'
  | 'finalizing'
  | 'cancelling'
  | 'completed'
  | 'no_speech'
  | 'cancelled'
  | 'failed'

export type FileTranscriptionEngine = 'local' | 'cloud'

export interface FileTranscriptionCloudProfile {
  id: string
  label: string
  provider: string
  model: string
  windowSecondsOptions: number[]
  /** Why the backend window options could not be read; '' means they were read. */
  windowSecondsOptionsError: string
  /** Configuration-readiness verdict from describeAsrMissing; '' means ready. */
  missing: string
  /** Deepgram only: whether this profile opted in to billable keyterms. */
  deepgramKeytermsEnabled?: boolean
}

interface FileTranscriptionCloudRequest {
  label: string
  config: AsrProviderConfig
  windowSeconds: number | null
}

export interface FileTranscriptionSnapshot {
  jobId: string
  sequence: number
  phase: FilePhase
  engine: FileTranscriptionEngine
  cloudLabel: string | null
  durationMs: number | null
  processedMs: number
  savedMs: number
  text: string
  draftPath: string | null
  txtPath: string | null
  markdownPath: string | null
  error: string | null
  warning: string | null
  retryableExport: boolean
  resourcesReleased: boolean
}

export interface FileMediaInfo {
  durationMs: number | null
  audioTracks: Array<{ index: number; label: string; isDefault: boolean }>
}

export type FileInspectionErrorKind = 'ffmpeg-tools' | 'media'

type FileInspectionError = Error & { inspectionKind?: FileInspectionErrorKind }

export interface FileTranscriptionModelOption {
  id: string
  name: string
}

export interface FileTranscriptionJobOptions {
  engine: FileTranscriptionEngine
  /** Installed (downloaded AND complete) local models, display names resolved for the current locale. */
  models: FileTranscriptionModelOption[]
  /** Non-empty when the installed-models list could not be read; models is then empty. */
  modelsError: string
  /** Resolved job model: remembered value if installed, else the global localAsr.modelId if installed,
   * else the first installed model, else ''. */
  modelId: string
  language: SpeechInputLanguage
  /** Global localAsr.accelerator value; the local worker needs it and the page has no control for it. */
  accelerator: string
  cloudProfiles: FileTranscriptionCloudProfile[]
  /** Non-empty when the cloud profile list could not be read; cloudProfiles is then empty. */
  cloudProfilesError: string
  /** Remembered profile if it still exists, else the active profile, else the first profile, else ''. */
  cloudProfileId: string
  /** Remembered cloud fragment duration; null delegates to the backend default. */
  cloudWindowSeconds: number | null
}

export interface FileTranscriptionStartOptions {
  filePath: string
  outputDirectory: string
  ffmpegDirectory: string | null
  audioStreamIndex: number | null
  engine?: FileTranscriptionEngine
  /** Per-job local model id (required for the local engine). */
  modelId?: string
  /** Per-job speech language for both engines; falls back to the global setting when omitted. */
  language?: SpeechInputLanguage
  cloudProfileId?: string | null
  /** Per-job cloud fragment duration; null delegates to the backend default. */
  cloudWindowSeconds?: number | null
  /** Fixed hotwords snapshot for this job; an empty list means no words, never a fallback. */
  hotwords?: string[]
}

export interface FileTranscriptionBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>
  copyText(text: string): Promise<void>
}

export interface FileTranscriptionAdmission {
  reserveFileTranscription(): void
  releaseFileTranscription(): void
  setFileTranscriptionAdmissionReady?(ready: boolean): void
}

interface FileTranscriptionIpcRequest {
  filePath: string
  outputDirectory: string
  ffmpegDirectory: string | null
  audioStreamIndex: number | null
  engine: FileTranscriptionEngine
  cloud: FileTranscriptionCloudRequest | null
  modelId?: string
  language?: SpeechInputLanguage
  accelerator?: string
  hotwords?: string[]
}

const defaultBridge: FileTranscriptionBridge = {
  invoke: <T>(command: string, args?: Record<string, unknown>) => bridge.invoke<T>(command, args),
  listen: <T>(event: string, handler: (event: { payload: T }) => void) => bridge.listen<T>(event, handler),
  copyText: async (text: string) => { await bridge.copyText(text) },
}

const defaultAdmission: FileTranscriptionAdmission = {
  reserveFileTranscription,
  releaseFileTranscription,
  setFileTranscriptionAdmissionReady,
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Narrows untyped input (settings storage, optional caller arguments) to the
// wire type of the cloud window field; membership in the provider's options is
// checked by the page and, authoritatively, by the backend.
function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

interface CloudWindowOptions {
  seconds: number[]
  error: string
}

const NO_CLOUD_WINDOW_OPTIONS: CloudWindowOptions = { seconds: [], error: '' }

export function normalizeInspectionFailure(reason: unknown): unknown {
  if (typeof reason !== 'object' || reason === null) return reason
  const candidate = reason as { kind?: unknown; message?: unknown }
  if ((candidate.kind === 'ffmpeg-tools' || candidate.kind === 'media') && typeof candidate.message === 'string') {
    const error = new Error(candidate.message) as FileInspectionError
    error.inspectionKind = candidate.kind
    return error
  }
  return reason
}

export function formatFileDuration(durationMs: number | null): string {
  if (durationMs === null || durationMs < 0) return ''
  const totalSeconds = Math.floor(durationMs / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function formatFilePathForDisplay(path: string): string {
  const trimmed = path.trim()
  if (trimmed.length <= 88) return trimmed
  return `${trimmed.slice(0, 40)}...${trimmed.slice(-45)}`
}

export function isRetryableExportFailure(snapshot: Pick<FileTranscriptionSnapshot, 'phase' | 'resourcesReleased' | 'retryableExport'>): boolean {
  return snapshot.phase === 'failed' && snapshot.resourcesReleased && snapshot.retryableExport
}

export class FileTranscriptionService {
  private snapshot: FileTranscriptionSnapshot | null = null
  private readonly listeners = new Set<() => void>()
  private unlisten: (() => void) | null = null
  private initialized = false
  private initPromise: Promise<void> | null = null
  private initializationError: string | null = null
  private epoch = 0
  private lastSequence = 0
  private reservationHeld = false
  private reservationJobId: string | null = null
  private inspectionGeneration = 0

  constructor(
    private readonly ipc: FileTranscriptionBridge = defaultBridge,
    private readonly admission: FileTranscriptionAdmission = defaultAdmission,
  ) {}

  getSnapshot = (): FileTranscriptionSnapshot | null => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getInitializationError = (): string | null => this.initializationError

  dispose = (): void => {
    this.epoch += 1
    this.unlisten?.()
    this.unlisten = null
    this.initialized = false
    // The in-flight operation is invalidated by the epoch bump; a later init()
    // must start a fresh operation instead of adopting the abandoned one.
    this.initPromise = null
    this.initializationError = null
    this.snapshot = null
    this.lastSequence = 0
    this.releaseReservation()
  }

  async init(): Promise<void> {
    if (this.initialized && !this.initializationError) return
    if (this.initialized) this.initialized = false
    if (this.initPromise) return this.initPromise

    const generation = this.epoch
    this.admission.setFileTranscriptionAdmissionReady?.(false)
    const operation = (async () => {
      try {
        if (!this.unlisten) {
          const unlisten = await this.ipc.listen<FileTranscriptionSnapshot>(
            'file-transcription-state',
            (event) => this.receiveSnapshot(event.payload, generation),
          )
          if (generation !== this.epoch) {
            unlisten()
            return
          }
          this.unlisten = unlisten
        }
        const current = await this.ipc.invoke<FileTranscriptionSnapshot | null>('get_file_transcription_state')
        if (generation !== this.epoch) return
        if (current) this.acceptSnapshot(current)
        this.initialized = true
        this.initializationError = null
        this.admission.setFileTranscriptionAdmissionReady?.(true)
        this.notify()
      } catch (error) {
        if (generation !== this.epoch) return
        this.initializationError = errorMessage(error)
        // A failed restore must not lock local capture out forever: keep the
        // admission open and surface the failure through the Files page retry.
        // The native file/resource leases remain the conflict guard.
        this.admission.setFileTranscriptionAdmissionReady?.(true)
        this.notify()
        throw error
      }
    })()
    this.initPromise = operation
    void operation.then(
      () => { if (this.initPromise === operation) this.initPromise = null },
      () => { if (this.initPromise === operation) this.initPromise = null },
    )
    return operation
  }

  async inspect(filePath: string, ffmpegDirectory: string | null): Promise<FileMediaInfo | null> {
    await this.init()
    const generation = ++this.inspectionGeneration
    try {
      const result = await this.ipc.invoke<FileMediaInfo>('inspect_transcription_file', {
        filePath,
        ffmpegDirectory,
      })
      return generation === this.inspectionGeneration ? result : null
    } catch (error) {
      if (generation !== this.inspectionGeneration) return null
      throw normalizeInspectionFailure(error)
    }
  }

  async detectFfmpegDirectory(): Promise<string | null> {
    return this.ipc.invoke<string | null>('detect_ffmpeg_directory')
  }

  async getCloudProfiles(): Promise<{ profiles: FileTranscriptionCloudProfile[]; activeId: string }> {
    const state = await loadAsrProfiles()
    const eligibleProfiles = state.profiles.filter(supportsBatchAsr)
    const windowOptionsByProvider = new Map<string, CloudWindowOptions>()
    const providers = [...new Set(eligibleProfiles.map((profile) => profile.provider))]
    // The window options only refine an optional control, so a failed lookup is
    // recorded on the affected profiles instead of failing the whole profile list.
    await Promise.all(providers.map(async (provider) => {
      try {
        const seconds = await this.ipc.invoke<number[]>('get_file_transcription_cloud_window_options', { provider })
        windowOptionsByProvider.set(provider, { seconds, error: '' })
      } catch (reason) {
        windowOptionsByProvider.set(provider, { seconds: [], error: errorMessage(reason) })
      }
    }))
    return {
      profiles: eligibleProfiles.map((profile) =>
        this.cloudProfileMetadata(profile, windowOptionsByProvider.get(profile.provider) ?? NO_CLOUD_WINDOW_OPTIONS),
      ),
      activeId: eligibleProfiles.some((profile) => profile.id === state.activeId)
        ? state.activeId
        : (eligibleProfiles[0]?.id ?? ''),
    }
  }

  async loadJobOptions(): Promise<FileTranscriptionJobOptions> {
    const [
      storedEngine,
      rememberedModelId,
      rememberedCloudProfileId,
      storedCloudWindowSeconds,
      storedLanguage,
      globalLanguage,
      acceleratorValue,
      globalModelId,
    ] = await Promise.all([
      getSetting<string>('fileTranscription.engine'),
      getSetting<string>('fileTranscription.modelId'),
      getSetting<string>('fileTranscription.cloudProfileId'),
      getSetting<unknown>('fileTranscription.cloudWindowSeconds'),
      getSetting<string>('fileTranscription.language'),
      getSpeechInputLanguage(),
      getSetting<string>('localAsr.accelerator'),
      getSelectedLocalModelId(),
    ])

    const [modelsResult, profilesResult] = await Promise.allSettled([
      this.ipc.invoke<Array<{ id: string; name: string; complete: boolean }>>('list_downloaded_models'),
      this.getCloudProfiles(),
    ])

    let models: FileTranscriptionModelOption[] = []
    let modelsError = ''
    if (modelsResult.status === 'fulfilled') {
      models = modelsResult.value
        .filter((model) => model.complete === true)
        .map((model) => ({ id: model.id, name: localModelDisplayName(model) }))
    } else {
      modelsError = errorMessage(modelsResult.reason)
    }

    let cloudProfiles: FileTranscriptionCloudProfile[] = []
    let cloudProfilesError = ''
    let activeId = ''
    if (profilesResult.status === 'fulfilled') {
      cloudProfiles = profilesResult.value.profiles
      activeId = profilesResult.value.activeId
    } else {
      cloudProfilesError = errorMessage(profilesResult.reason)
    }

    const rememberedLanguage =
      typeof storedLanguage === 'string' && storedLanguage !== ''
        ? normalizeSpeechInputLanguage(storedLanguage)
        : globalLanguage
    const modelIds = new Set(models.map((model) => model.id))
    const modelId =
      modelsError !== ''
        ? ''
        : modelIds.has(String(rememberedModelId))
          ? String(rememberedModelId)
          : modelIds.has(globalModelId)
            ? globalModelId
            : (models[0]?.id ?? '')
    const profileIds = new Set(cloudProfiles.map((profile) => profile.id))
    const cloudProfileId =
      cloudProfilesError !== ''
        ? ''
        : profileIds.has(String(rememberedCloudProfileId))
          ? String(rememberedCloudProfileId)
          : profileIds.has(activeId)
            ? activeId
            : (cloudProfiles[0]?.id ?? '')
    const cloudWindowSeconds = finiteNumberOrNull(storedCloudWindowSeconds)

    return {
      engine: storedEngine === 'cloud' ? 'cloud' : 'local',
      models,
      modelsError,
      modelId,
      language: rememberedLanguage,
      accelerator: String(acceleratorValue || 'auto'),
      cloudProfiles,
      cloudProfilesError,
      cloudProfileId,
      cloudWindowSeconds,
    }
  }

  async rememberJobSelection(
    patch: Partial<Pick<FileTranscriptionJobOptions, 'engine' | 'modelId' | 'language' | 'cloudProfileId' | 'cloudWindowSeconds'>>,
  ): Promise<void> {
    await Promise.all(Object.entries(patch).map(([key, value]) => setSetting(`fileTranscription.${key}`, value)))
  }

  async startWithCurrentSettings(options: FileTranscriptionStartOptions): Promise<FileTranscriptionSnapshot> {
    const {
      engine: requestedEngine,
      cloudProfileId,
      cloudWindowSeconds: requestedCloudWindowSeconds,
      modelId: requestedModelId,
      language: requestedLanguage,
      ...fileOptions
    } = options
    const engine = requestedEngine ?? 'local'
    const language = requestedLanguage ?? (await getSpeechInputLanguage())
    return this.startReserved(engine, async () => {
      if (engine === 'cloud') {
        return this.buildCloudRequest(fileOptions, cloudProfileId, language, requestedCloudWindowSeconds)
      }
      const modelId = String(requestedModelId ?? '').trim()
      if (!modelId) throw new Error('A local ASR model must be selected')
      const invokeIpc: LocalModelIpc = (command, args) => this.ipc.invoke(command, args)
      // Keep the downloaded-model guard: an unreadable list stops the start before
      // the worker is invoked. A readable list that lacks the model still reaches
      // the worker, which reports the real reason.
      await checkLocalModelInstalled(invokeIpc, modelId)
      const acceleratorValue = await getSetting<string>('localAsr.accelerator')
      return {
        ...fileOptions,
        engine: 'local',
        cloud: null,
        modelId,
        language,
        accelerator: String(acceleratorValue || 'auto'),
      }
    })
  }

  private async startReserved(
    engine: FileTranscriptionEngine,
    loadRequest: () => Promise<FileTranscriptionIpcRequest>,
  ): Promise<FileTranscriptionSnapshot> {
    await this.init()
    const needsReservation = engine === 'local'
    if (needsReservation) {
      this.admission.reserveFileTranscription()
      this.reservationHeld = true
    }
    let pendingReservation = needsReservation
    try {
      const request = await loadRequest()
      const result = await this.ipc.invoke<FileTranscriptionSnapshot>('start_file_transcription', { request })
      const accepted = this.acceptSnapshot(result)
      if (accepted) {
        if (result.resourcesReleased && needsReservation) this.releaseReservation()
        else if (needsReservation) this.reservationJobId = result.jobId
      } else if (this.snapshot?.resourcesReleased) {
        if (needsReservation) this.releaseReservation()
      }
      pendingReservation = false
      return accepted ? result : (this.snapshot ?? result)
    } catch (error) {
      if (pendingReservation && this.reservationJobId === null) this.releaseReservation()
      throw error
    }
  }

  async cancel(): Promise<void> {
    await this.init()
    const jobId = this.snapshot?.jobId
    if (!jobId || !this.snapshot || this.snapshot.resourcesReleased) {
      throw new Error('No active file transcription job')
    }
    await this.ipc.invoke<void>('cancel_file_transcription', { jobId })
  }

  async retryExport(jobId: string): Promise<FileTranscriptionSnapshot> {
    await this.init()
    if (this.snapshot?.jobId !== jobId) throw new Error('File transcription job is no longer current')
    const result = await this.ipc.invoke<FileTranscriptionSnapshot>('retry_file_transcription_export', { jobId })
    this.acceptSnapshot(result)
    return result
  }

  async copyText(text: string): Promise<void> {
    await this.ipc.copyText(text)
  }

  private receiveSnapshot(next: FileTranscriptionSnapshot, generation: number): void {
    // An event that was already queued when dispose() ran the unlisten may
    // arrive through the outlived listener; it must not revive the instance or
    // re-claim the admission the disposal just released.
    if (generation !== this.epoch) return
    try {
      this.acceptSnapshot(next)
    } catch (error) {
      // A rejected reservation (the local engine is busy) is transient and
      // re-syncs on the next accepted snapshot; it must not latch the
      // initialization readiness closed, or the next local capture would stay
      // blocked for the session with no automatic recovery.
      this.initializationError = errorMessage(error)
      this.notify()
    }
  }

  private acceptSnapshot(next: FileTranscriptionSnapshot): boolean {
    // Snapshots describe state, not events: a newer snapshot always supersedes
    // an older one, so an out-of-order arrival (lower sequence) is dropped on
    // purpose instead of being replayed.
    if (next.sequence <= this.lastSequence) return false
    const currentIsActive = this.snapshot !== null && !this.snapshot.resourcesReleased
    if (currentIsActive && this.snapshot?.jobId !== next.jobId) return false

    const needsReservation = next.engine === 'local' && !next.resourcesReleased
    if (needsReservation && !this.reservationHeld) {
      this.admission.reserveFileTranscription()
      this.reservationHeld = true
    }
    this.lastSequence = next.sequence
    this.snapshot = next
    if (next.resourcesReleased) {
      if (this.reservationJobId === next.jobId) this.releaseReservation()
    } else if (next.engine === 'local') {
      this.reservationJobId = next.jobId
    } else if (this.reservationJobId === next.jobId) {
      this.releaseReservation()
    }
    this.notify()
    return true
  }

  private releaseReservation(): void {
    if (!this.reservationHeld) return
    this.admission.releaseFileTranscription()
    this.reservationHeld = false
    this.reservationJobId = null
  }

  private cloudProfileMetadata(
    profile: AsrProfile,
    windowOptions: CloudWindowOptions = NO_CLOUD_WINDOW_OPTIONS,
  ): FileTranscriptionCloudProfile {
    const entry = findAsrProvider(profile.provider)
    return {
      id: profile.id,
      label: entry?.label ?? profile.provider,
      provider: profile.provider,
      model: profile.model,
      windowSecondsOptions: windowOptions.seconds,
      windowSecondsOptionsError: windowOptions.error,
      // The canonical readiness predicate shared with the settings cards and
      // mode status; the page needs the verdict, never the credentials.
      missing: describeAsrMissing(profile),
      ...(profile.provider === 'deepgram' && {
        deepgramKeytermsEnabled: profile.deepgramKeytermsEnabled === true,
      }),
    }
  }

  private async buildCloudRequest(
    options: FileTranscriptionStartOptions,
    cloudProfileId: string | null | undefined,
    language: SpeechInputLanguage,
    cloudWindowSeconds: number | null | undefined,
  ): Promise<FileTranscriptionIpcRequest> {
    if (!cloudProfileId) throw new Error('A cloud ASR profile must be selected')
    const state = await loadAsrProfiles()
    const profile = state.profiles.find(({ id }) => id === cloudProfileId)
    if (!profile) throw new Error(`Cloud ASR profile not found: ${cloudProfileId}`)
    if (isLiveOnlyAsrProvider(profile.provider)) {
      const label = findAsrProvider(profile.provider)?.label ?? profile.provider
      throw new Error(t('asr.err.liveOnlyBatch', { label }))
    }
    const profileSnapshot = { ...profile }
    const metadata = this.cloudProfileMetadata(profileSnapshot)
    const cloud = {
      label: metadata.label,
      config: buildAsrProviderConfig(profileSnapshot, language),
      windowSeconds: finiteNumberOrNull(cloudWindowSeconds),
    }
    return {
      ...options,
      language,
      engine: 'cloud',
      cloud,
    }
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener())
  }
}

export const fileTranscriptionService = new FileTranscriptionService()

// HMR cleanup: release the Tauri listener and file reservation so a hot-replaced module cannot double-consume state events
if ((import.meta as unknown as Record<string, unknown>).hot) {
  const hot = (import.meta as unknown as Record<string, unknown>).hot as { dispose: (cb: () => void) => void }
  hot.dispose(() => {
    console.log('[fileTranscription] HMR dispose: unsubscribing state listener')
    fileTranscriptionService.dispose()
  })
}
