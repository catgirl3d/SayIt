import { beforeEach, describe, expect, it, vi } from 'vitest'

const runtimeEvents = vi.hoisted(() => vi.fn())
vi.mock('@/services/debugLog', () => ({ addRuntimeEvent: runtimeEvents }))

import { t } from '@/i18n'
import type { WorkMode } from '@/services/transcription'
import { RecorderAdmission } from '../recorderAdmission'

function setup(initial: {
  mode?: WorkMode
  runMode?: WorkMode | null
  busy?: boolean
  translating?: boolean
  filesReady?: boolean
} = {}) {
  const state = {
    mode: initial.mode ?? 'local' as WorkMode,
    runMode: initial.runMode ?? null,
    busy: initial.busy ?? false,
    translating: initial.translating ?? false,
  }
  const admission = new RecorderAdmission({
    currentMode: () => state.mode,
    runMode: () => state.runMode,
    isDictationBusy: () => state.busy,
    isRecorderBusy: () => state.busy || state.translating,
  })
  admission.setFileTranscriptionAdmissionReady(initial.filesReady ?? true)
  return { admission, state }
}

function expectFileAdmission(admission: RecorderAdmission, refused: boolean) {
  const reserve = () => admission.reserveFileTranscription()
  if (!refused) expect(reserve).not.toThrow()
  // An admitted file holds the engine itself, so the next one is refused in both cases.
  expect(reserve).toThrow(t('filesBusy'))
}

beforeEach(() => {
  runtimeEvents.mockReset()
})

describe('RecorderAdmission', () => {
  describe('claimForSubtitles', () => {
    it('gives subtitles the provider until they release it', () => {
      const { admission } = setup()
      expect(admission.subtitlesActive).toBe(false)
      admission.claimForSubtitles('local')
      expect(admission.subtitlesActive).toBe(true)
      expect(() => admission.claimForSubtitles('local')).toThrow(t('systemAudio.busy'))
      admission.releaseFromSubtitles()
      expect(admission.subtitlesActive).toBe(false)
      expect(() => admission.claimForSubtitles('local')).not.toThrow()
    })

    it('refuses while dictation is busy, before any question about files', () => {
      const { admission } = setup({ busy: true, filesReady: false })
      expect(() => admission.claimForSubtitles('local')).toThrow(t('systemAudio.busy'))
      expect(admission.subtitlesActive).toBe(false)
    })

    it('refuses local subtitles until it is known whether a file runs', () => {
      const { admission } = setup({ filesReady: false })
      expect(() => admission.claimForSubtitles('local')).toThrow(t('filesUnavailable'))
      admission.setFileTranscriptionAdmissionReady(true)
      admission.claimForSubtitles('local')
      expect(admission.subtitlesActive).toBe(true)
    })

    it('refuses local subtitles while a file uses the local engine', () => {
      const { admission } = setup()
      admission.reserveFileTranscription()
      expect(() => admission.claimForSubtitles('local')).toThrow(t('filesBusy'))
      admission.releaseFileTranscription()
      admission.claimForSubtitles('local')
      expect(admission.subtitlesActive).toBe(true)
    })

    it('lets cloud subtitles run whatever the file service does', () => {
      const { admission } = setup({ mode: 'cloud_api' })
      admission.reserveFileTranscription()
      admission.setFileTranscriptionAdmissionReady(false)
      admission.claimForSubtitles('cloud_api')
      expect(admission.subtitlesActive).toBe(true)
    })

    it('judges the local engine by the claimed subtitle mode, not the dictation mode', () => {
      const { admission } = setup({ mode: 'cloud_api' })
      admission.claimForSubtitles('local')
      expect(() => admission.reserveFileTranscription()).toThrow(t('filesBusy'))
      admission.releaseFromSubtitles()
      expect(() => admission.reserveFileTranscription()).not.toThrow()
    })

    it('refuses a local subtitle claim until file admission is restored', () => {
      const { admission } = setup({ mode: 'cloud_api', filesReady: false })
      expect(() => admission.claimForSubtitles('local')).toThrow(t('filesUnavailable'))
      expect(admission.subtitlesActive).toBe(false)
    })

    it('admits a cloud subtitle claim while the file service is unknown', () => {
      const { admission } = setup({ mode: 'local', filesReady: false })
      admission.claimForSubtitles('cloud_api')
      expect(admission.subtitlesActive).toBe(true)
    })

    it('guards the local engine for a cloud dictation mode while a file reservation is held', () => {
      const { admission } = setup({ mode: 'cloud_api' })
      admission.reserveFileTranscription()
      expect(() => admission.claimForSubtitles('local')).toThrow(t('filesBusy'))
      expect(admission.subtitlesActive).toBe(false)
    })
  })

  describe('assertLocalSystemAudioAdmission', () => {
    it('refuses until it is known whether a file runs', () => {
      const { admission } = setup({ filesReady: false })
      expect(() => admission.assertLocalSystemAudioAdmission()).toThrow(t('filesUnavailable'))
    })

    it('refuses while a file uses the local engine', () => {
      const { admission } = setup()
      admission.reserveFileTranscription()
      expect(() => admission.assertLocalSystemAudioAdmission()).toThrow(t('filesBusy'))
    })

    it.each([
      { name: 'the confirmed provider is local', claimed: true, refused: true },
      { name: 'no subtitle session', claimed: false, refused: false },
    ] as const)(
      'decides whether a file is refused when $name: $refused',
      ({ claimed, refused }) => {
        const { admission } = setup({ mode: 'cloud_api' })
        if (claimed) admission.claimForSubtitles('cloud_api')
        admission.assertLocalSystemAudioAdmission()
        expectFileAdmission(admission, refused)
      },
    )
  })

  describe('reserveFileTranscription', () => {
    it.each([
      { name: 'a local run is active', runMode: 'local', mode: 'local', refused: true },
      { name: 'a local run outlives a switch to cloud', runMode: 'local', mode: 'cloud_api', refused: true },
      { name: 'a cloud run outlives a switch to local', runMode: 'cloud_api', mode: 'local', refused: false },
      { name: 'a local recorder is busy without a run', runMode: null, mode: 'local', refused: true },
      { name: 'a cloud recorder is busy without a run', runMode: null, mode: 'cloud_api', refused: false },
    ] as const)('decides whether a file is refused when $name: $refused', ({ runMode, mode, refused }) => {
      const { admission } = setup({ runMode, mode, busy: true })
      expectFileAdmission(admission, refused)
    })

    it('refuses a second file until the first is released', () => {
      const { admission } = setup()
      admission.reserveFileTranscription()
      expect(() => admission.reserveFileTranscription()).toThrow(t('filesBusy'))
      admission.releaseFileTranscription()
      expect(() => admission.reserveFileTranscription()).not.toThrow()
    })

    it.each([
      { mode: 'local', refused: true },
      { mode: 'cloud_api', refused: false },
    ] as const)('decides whether a file is refused during $mode subtitles: $refused', ({ mode, refused }) => {
      const { admission } = setup({ mode })
      admission.claimForSubtitles(mode)
      expectFileAdmission(admission, refused)
    })
  })

  describe('during a translation', () => {
    it('refuses subtitles, which need the overlay', () => {
      const { admission } = setup({ translating: true })
      expect(() => admission.claimForSubtitles('local')).toThrow(t('systemAudio.busy'))
    })

    it('admits a file, which needs only the speech engine', () => {
      const { admission } = setup({ mode: 'local', translating: true })
      expect(() => admission.reserveFileTranscription()).not.toThrow()
    })
  })

  describe('refuseLocalDictation', () => {
    it('refuses local dictation until it is known whether a file runs', () => {
      const { admission } = setup({ filesReady: false })
      expect(admission.refuseLocalDictation('local')).toBe(t('filesUnavailable'))
      expect(runtimeEvents.mock.calls).toEqual([
        ['info', 'recorder', 'Ignored local start while file transcription admission is restoring'],
      ])
    })

    it('refuses local dictation while a file uses the local engine', () => {
      const { admission, state } = setup({ mode: 'cloud_api' })
      admission.reserveFileTranscription()
      state.mode = 'local'
      expect(admission.refuseLocalDictation('local')).toBe(t('filesBusy'))
      expect(runtimeEvents.mock.calls).toEqual([
        [
          'info',
          'recorder',
          'Ignored local start while file transcription owns local admission',
          { blockedMode: 'cloud_api' },
        ],
      ])
    })

    it('allows local dictation when nothing uses the engine and never refuses cloud dictation', () => {
      const { admission } = setup()
      expect(admission.refuseLocalDictation('local')).toBeNull()
      admission.reserveFileTranscription()
      admission.setFileTranscriptionAdmissionReady(false)
      expect(admission.refuseLocalDictation('cloud_api')).toBeNull()
      expect(runtimeEvents).not.toHaveBeenCalled()
      expect(admission.refuseLocalDictation('local')).toBe(t('filesUnavailable'))
    })
  })
})
