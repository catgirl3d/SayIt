import { t } from '@/i18n'
import { addRuntimeEvent } from '../debugLog'
import type { WorkMode } from '../transcription'

export interface RecorderAdmissionPorts {
  /** Work mode of the selected provider; the user can switch it at any time. */
  currentMode: () => WorkMode
  /** Work mode the current dictation run started with, or null between runs. */
  runMode: () => WorkMode | null
  /** Dictation is starting, recording, processing or still waiting for a late result. A
   *  translation does not count: it never uses the speech engine. */
  isDictationBusy: () => boolean
  /** A dictation or a translation owns the overlay. */
  isRecorderBusy: () => boolean
}

/**
 * Decides who may use what the recorder shares. The provider and the overlay belong either to
 * dictation or to computer subtitles. The local engine serves one of dictation, subtitles and file
 * transcription at a time.
 */
export class RecorderAdmission {
  /** Work mode of the subtitle session that owns the provider and the overlay. */
  private subtitleMode: WorkMode | null = null
  /** Set while a file uses the local engine; blockedMode is the work mode selected at that moment. */
  private fileReservation: { blockedMode: WorkMode } | null = null
  /** False while the file service restores its native state: a file may still be running unseen. */
  private fileAdmissionReady = false

  constructor(private readonly ports: RecorderAdmissionPorts) {}

  get subtitlesActive(): boolean {
    return this.subtitleMode !== null
  }

  /** Gives the provider and the overlay to subtitles, or throws the reason for the user. The mode is the
   *  engine the subtitle session will actually run on, not the dictation mode selected meanwhile. */
  claimForSubtitles(mode: WorkMode): void {
    if (this.subtitlesActive || this.ports.isRecorderBusy()) throw new Error(t('systemAudio.busy'))
    if (mode === 'local') {
      if (!this.fileAdmissionReady) throw new Error(t('filesUnavailable'))
      if (this.fileReservation) throw new Error(t('filesBusy'))
    }
    this.subtitleMode = mode
  }

  releaseFromSubtitles(): void {
    this.subtitleMode = null
  }

  /** Throws when subtitles may not use the local engine. Called once their own provider is known
   *  to be local, which the mode at the time of the claim does not guarantee. */
  assertLocalSystemAudioAdmission(): void {
    if (!this.fileAdmissionReady) throw new Error(t('filesUnavailable'))
    if (this.subtitlesActive) this.subtitleMode = 'local'
    if (this.fileReservation) throw new Error(t('filesBusy'))
  }

  setFileTranscriptionAdmissionReady(ready: boolean): void {
    this.fileAdmissionReady = ready
  }

  /** Reserves the local engine for a file, or throws when something already uses it. */
  reserveFileTranscription(): void {
    if (this.fileReservation) throw new Error(t('filesBusy'))
    const mode = this.ports.currentMode()
    // A run keeps the mode it started with. Without one, a busy recorder (for example one waiting
    // for a late result) is judged by the selected mode.
    const runMode = this.ports.runMode()
    const localDictationActive = runMode === 'local'
      || (runMode === null && mode === 'local' && this.ports.isDictationBusy())
    if (localDictationActive || this.subtitleMode === 'local') throw new Error(t('filesBusy'))
    this.fileReservation = { blockedMode: mode }
  }

  releaseFileTranscription(): void {
    this.fileReservation = null
  }

  /** Why a dictation in this mode may not use the local engine, as text for the user; null when it may. */
  refuseLocalDictation(mode: WorkMode): string | null {
    if (mode !== 'local') return null
    if (!this.fileAdmissionReady) {
      addRuntimeEvent(
        'info',
        'recorder',
        'Ignored local start while file transcription admission is restoring',
      )
      return t('filesUnavailable')
    }
    if (this.fileReservation) {
      addRuntimeEvent(
        'info',
        'recorder',
        'Ignored local start while file transcription owns local admission',
        { blockedMode: this.fileReservation.blockedMode },
      )
      return t('filesBusy')
    }
    return null
  }
}
