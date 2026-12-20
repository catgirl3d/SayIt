import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefault } from '@/services/defaults'
import { getSystemAudioDualSubtitles, listSystemAudioDevices, systemAudioSession } from '@/services/systemAudio'
import { getWorkMode } from '@/services/transcription'
import SystemAudio, { buildTranslationOptions, defaultSubtitleTargetLanguage, SystemAudioControls } from '../SystemAudio'
import type { SelectOption } from '@/components/ui/select'
import type { PromptPreset } from '@/services/store'
import { emptyAsrProfile, type AsrProfile } from '@/services/settings/asrProviderCatalog'
import type { SpeechInputLanguage } from '@/services/speechInputLanguage'
import type { AiProfile } from '@/services/settings/aiProviderCatalog'

const pageMocks = vi.hoisted(() => ({
  switchProps: [] as Array<{ checked: boolean; disabled?: boolean; label?: string; labelledBy?: string; onChange: () => void }>,
  buttonProps: [] as Array<{ children?: unknown; ariaLabel?: string; disabled?: boolean; onClick?: (event?: unknown) => void }>,
  effects: [] as Array<() => void | (() => void)>,
  stateValues: [] as unknown[],
  stateCursor: 0,
  getSetting: vi.fn(),
  getPromptPresets: vi.fn(),
  setSetting: vi.fn(),
  loadAsrProfiles: vi.fn(),
  loadAiProfiles: vi.fn(),
  loadSubtitleLocalModels: vi.fn(),
  sourceLanguage: 'auto' as SpeechInputLanguage,
  selectProps: [] as Array<{
    labelledBy?: string
    value: string
    disabled?: boolean
    options?: SelectOption[]
    onChange: (value: string) => void
  }>,
  segmentedProps: [] as Array<{
    labelledBy?: string
    value: string
    disabled?: boolean
    options?: ReadonlyArray<{ value: string; label: string }>
    onChange: (value: string) => void
  }>,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

vi.mock('@/services/transcription', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/transcription')>()
  return { ...actual, getWorkMode: vi.fn(() => 'cloud_api') }
})

vi.mock('@/services/settings/asrProfileStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/settings/asrProfileStore')>()
  return {
    ...actual,
    loadAsrProfiles: pageMocks.loadAsrProfiles,
  }
})

vi.mock('@/services/settings/aiProfileStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/settings/aiProfileStore')>()
  return { ...actual, loadAiProfiles: pageMocks.loadAiProfiles }
})

vi.mock('@/services/debugLog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/debugLog')>()
  return { ...actual, addRuntimeEvent: vi.fn() }
})

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: <T,>(initial: T): [T, (next: T | ((previous: T) => T)) => void] => {
      const index = pageMocks.stateCursor++
      if (!(index in pageMocks.stateValues)) pageMocks.stateValues[index] = initial
      return [pageMocks.stateValues[index] as T, (next) => {
        pageMocks.stateValues[index] = typeof next === 'function'
          ? (next as (previous: T) => T)(pageMocks.stateValues[index] as T)
          : next
      }]
    },
    useEffect: (effect: () => void | (() => void)) => {
      pageMocks.effects.push(effect)
    },
    useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
    useLayoutEffect: () => undefined,
  }
})

vi.mock('@/services/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/store')>()
  return {
    ...actual,
    getSetting: pageMocks.getSetting,
    getPromptPresets: pageMocks.getPromptPresets,
    setSetting: pageMocks.setSetting,
  }
})

vi.mock('@/services/systemAudio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/systemAudio')>()
  return {
    ...actual,
    listSystemAudioDevices: vi.fn().mockResolvedValue([]),
    getSystemAudioSourceLanguage: vi.fn().mockImplementation(() => pageMocks.sourceLanguage),
    getSystemAudioMaxSegmentSeconds: vi.fn().mockResolvedValue(6),
    getSystemAudioDualSubtitles: vi.fn().mockResolvedValue(false),
    listSubtitleLocalModels: pageMocks.loadSubtitleLocalModels,
  }
})

vi.mock('@/components/ui/switch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/switch')>()
  const React = await import('react')
  return {
    ...actual,
    Switch: (props: Parameters<typeof actual.Switch>[0]) => {
      pageMocks.switchProps.push(props)
      return React.createElement(actual.Switch, props)
    },
  }
})

vi.mock('@/components/ui/select', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/select')>()
  const React = await import('react')
  return {
    ...actual,
    Select: (props: Parameters<typeof actual.Select>[0]) => {
      pageMocks.selectProps.push(props)
      return React.createElement(actual.Select, props)
    },
  }
})

vi.mock('@/components/ui/segmented', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/segmented')>()
  const React = await import('react')
  return {
    ...actual,
    Segmented: (props: Parameters<typeof actual.Segmented<string>>[0]) => {
      pageMocks.segmentedProps.push(props)
      return React.createElement(actual.Segmented<string>, props)
    },
  }
})

vi.mock('@/components/ui/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/button')>()
  const React = await import('react')
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      pageMocks.buttonProps.push({
        children: props.children,
        ariaLabel: props['aria-label'],
        disabled: props.disabled,
        onClick: props.onClick as unknown as ((event?: unknown) => void) | undefined,
      })
      return React.createElement(actual.Button, props)
    },
  }
})

// The real Modal renders through a portal, which the static server renderer rejects. An open dialog
// is rendered in place instead, so its controls stay reachable through the Switch and Button spies.
vi.mock('@/components/ui/modal', async () => {
  const React = await import('react')
  return {
    Modal: ({ title, children }: { title: string; children: ReactNode }) => (
      React.createElement('div', { role: 'dialog', 'aria-label': title }, children)
    ),
  }
})

beforeEach(() => {
  vi.mocked(getWorkMode).mockReturnValue('cloud_api')
  pageMocks.loadAsrProfiles.mockReset().mockResolvedValue({
    profiles: [{ ...emptyAsrProfile('deepgram'), id: 'deepgram-account', model: 'nova-3', apiKey: 'key' }],
    activeId: 'deepgram-account',
  })
  pageMocks.loadAiProfiles.mockReset().mockResolvedValue({ profiles: [], activeId: '' })
  pageMocks.loadSubtitleLocalModels.mockReset().mockResolvedValue([])
  pageMocks.sourceLanguage = 'auto'
  pageMocks.buttonProps.length = 0
  pageMocks.selectProps.length = 0
  pageMocks.segmentedProps.length = 0
})

const CONFIGURE_CAPTIONS = 'Configure captions'
const CONFIGURE_SAVING = 'Configure saving subtitles'
const CONFIGURE_DIAGNOSTICS = 'Configure diagnostics'

/** The markup of a settings row's button, found by the accessible name that names its action. */
const settingsRow = (markup: string, configureLabel: string) => markup.match(new RegExp(`<button\\b[^>]*aria-label="${configureLabel}"[\\s\\S]*?</button>`))?.[0] ?? ''
const diagnosticsRow = (markup: string) => settingsRow(markup, CONFIGURE_DIAGNOSTICS)

/**
 * Opens a settings dialog the way a user does, through its row button. The open dialog is page
 * state, so it stays open for the renders that follow. The page must already be rendered once.
 */
function openSettingsDialog(configureLabel: string) {
  pageMocks.buttonProps.length = 0
  pageMocks.stateCursor = 0
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
  const configureButton = pageMocks.buttonProps.find(({ ariaLabel }) => ariaLabel === configureLabel)
  expect(configureButton, configureLabel).toBeDefined()
  configureButton?.onClick?.()
  pageMocks.stateCursor = 0
}

describe('system audio translation options', () => {
  it('derives language values from builtin translate presets only', () => {
    const presets: PromptPreset[] = [
      { id: 'translate_de', name: 'Translate to German', systemPrompt: 'German translation', builtin: true },
      { id: 'translate_xx', name: 'Custom translation', systemPrompt: 'Custom translation', builtin: false },
      { id: 'casual', name: 'Conversational cleanup', systemPrompt: 'Casual cleanup', builtin: true },
    ]

    expect(buildTranslationOptions(presets)).toEqual([{ value: 'de', label: 'Translate to German' }])
  })
})

describe('default subtitle target language', () => {
  const options: SelectOption[] = [
    { value: 'uk', label: 'Ukrainian' },
    { value: 'en', label: 'English' },
    { value: 'ru', label: 'Russian' },
  ]

  it('selects English when it matches the interface locale', () => {
    expect(defaultSubtitleTargetLanguage(options, 'en')).toBe('en')
  })

  it('selects Ukrainian when it matches the interface locale', () => {
    expect(defaultSubtitleTargetLanguage(options, 'uk')).toBe('uk')
  })

  it('selects the first option when the interface locale is not offered', () => {
    expect(defaultSubtitleTargetLanguage(options, 'de')).toBe('uk')
  })

  it('returns an empty value when no translation options are available', () => {
    expect(defaultSubtitleTargetLanguage([], 'en')).toBe('')
  })
})

describe('subtitle session controls', () => {
  it.each([
    { state: 'idle', action: 'Start subtitles', excluded: 'Pause' },
    { state: 'listening', action: 'Pause', excluded: 'Start subtitles' },
    { state: 'paused', action: 'Resume', excluded: 'Start subtitles' },
    { state: 'error', action: 'Resume', excluded: 'Start subtitles' },
  ] as const)('exposes the action belonging to the actual $state session', ({ state, action, excluded }) => {
    const markup = renderToStaticMarkup(createElement(SystemAudioControls, { state, busy: false, onAction: () => undefined }))
    expect(markup).toContain(action)
    expect(markup).not.toContain(excluded)
    if (state !== 'idle') expect(markup).toContain('Stop and return to dictation')
  })

  it('shows a short Stop label and keeps the full action as its accessible name and hint', () => {
    const markup = renderToStaticMarkup(createElement(SystemAudioControls, { state: 'listening', busy: false, onAction: () => undefined }))
    const stopButton = [...markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
      .map(([buttonMarkup]) => buttonMarkup)
      .find((buttonMarkup) => buttonMarkup.includes('aria-label="Stop and return to dictation"'))

    expect(stopButton).toContain('title="Stop and return to dictation"')
    expect(stopButton).toMatch(/<\/svg>Stop<\/button>$/)
  })

  it('keeps Stop available during startup but prevents duplicate stop requests during handback', () => {
    for (const state of ['starting', 'stopping'] as const) {
      const markup = renderToStaticMarkup(createElement(SystemAudioControls, { state, busy: true, onAction: () => undefined }))
      expect(markup).toContain('Stop and return to dictation')
      expect(markup.includes('disabled=""')).toBe(state === 'stopping')
    }
  })
})

describe('live system-audio recognition setting', () => {
  it('defaults off and persists the independent page switch without changing other modes', async () => {
    expect(getDefault('systemAudio.liveRecognitionEnabled')).toBe(false)

    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.effects.length = 0
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => getDefault(key, fallback))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockReset().mockResolvedValue(undefined)
    const initialMarkup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(initialMarkup).not.toContain('Live computer-audio recognition')

    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.stateCursor = 0
    pageMocks.switchProps.length = 0
    const markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition'))
      .toMatchObject({ checked: false, disabled: false })
    expect(markup).toContain('Live computer-audio recognition')
    pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')?.onChange()

    expect(pageMocks.setSetting).toHaveBeenCalledTimes(1)
    expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.liveRecognitionEnabled', true)
  })

  it('offers the live-recognition setting only while Deepgram is the active cloud profile', async () => {
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => getDefault(key, fallback))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockReset().mockResolvedValue(undefined)
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    pageMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [{ ...emptyAsrProfile('doubao_v2'), id: 'doubao-account', model: 'Doubao-Seed-ASR-2.0', apiKey: 'key' }],
      activeId: 'doubao-account',
    })

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    let markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    // The dialog is open (its other switch renders), so the missing live switch is the profile gate and not a closed dialog.
    expect(pageMocks.switchProps.some(({ label }) => label === 'Show original and translation')).toBe(true)
    expect(markup).not.toContain('Live computer-audio recognition')
    expect(pageMocks.switchProps.some(({ label }) => label === 'Live computer-audio recognition')).toBe(false)

    vi.mocked(getWorkMode).mockReturnValue('local')

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(pageMocks.switchProps.some(({ label }) => label === 'Show original and translation')).toBe(true)
    expect(markup).not.toContain('Live computer-audio recognition')
    expect(pageMocks.switchProps.some(({ label }) => label === 'Live computer-audio recognition')).toBe(false)
  })

  it('loads the saved opt-in into page state without writing other subtitle settings', async () => {
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.getSetting.mockClear()
    pageMocks.getSetting.mockImplementation(async (key: string, fallback: unknown) => (
      key === 'systemAudio.liveRecognitionEnabled' ? true : getDefault(key, fallback)
    ))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockClear()

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)

    expect(pageMocks.getSetting).toHaveBeenCalledWith('systemAudio.liveRecognitionEnabled')
    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    const markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const liveSwitchMarkup = [...markup.matchAll(/<button\b[^>]*role="switch"[^>]*>[\s\S]*?<\/button>/g)]
      .map(([switchMarkup]) => switchMarkup)
      .find((switchMarkup) => switchMarkup.includes('Live computer-audio recognition'))

    expect(liveSwitchMarkup).toContain('aria-checked="true"')
    expect(pageMocks.setSetting).not.toHaveBeenCalled()
  })

  it('reverts the live switch and shows the page error when persistence rejects', async () => {
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => (
      key === 'systemAudio.liveRecognitionEnabled' ? true : getDefault(key, fallback)
    ))
    pageMocks.getPromptPresets.mockResolvedValue([])
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    pageMocks.setSetting.mockReset().mockRejectedValue(new Error('write failed'))

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const liveSwitch = pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')

    const unhandledRejections: unknown[] = []
    const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason)
    const processEvents = Reflect.get(globalThis, 'process') as {
      on: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
      off: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
    }
    processEvents.on('unhandledRejection', onUnhandledRejection)
    try {
      liveSwitch?.onChange()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.liveRecognitionEnabled', false)
      expect(unhandledRejections).toEqual([])

      pageMocks.switchProps.length = 0
      pageMocks.stateCursor = 0
      const markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
      const liveSwitchMarkup = [...markup.matchAll(/<button\b[^>]*role="switch"[^>]*>[\s\S]*?<\/button>/g)]
        .map(([switchMarkup]) => switchMarkup)
        .find((switchMarkup) => switchMarkup.includes('Live computer-audio recognition'))

      expect(liveSwitchMarkup).toContain('aria-checked="true"')
      expect(markup).toMatch(/<p role="alert"[^>]*>[^<]+<\/p>/)
    } finally {
      processEvents.off('unhandledRejection', onUnhandledRejection)
    }
  })

  it('preserves the initial load error and disabled Start after a live-setting write succeeds', async () => {
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => (
      key === 'systemAudio.liveRecognitionEnabled' ? true : getDefault(key, fallback)
    ))
    pageMocks.getPromptPresets.mockResolvedValue([])
    vi.mocked(listSystemAudioDevices).mockRejectedValue(new Error('device list failed'))
    pageMocks.setSetting.mockReset().mockResolvedValue(undefined)

    try {
      renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
      pageMocks.effects[0]?.()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      openSettingsDialog(CONFIGURE_CAPTIONS)

      pageMocks.switchProps.length = 0
      pageMocks.stateCursor = 0
      const initialMarkup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
      const initialAlert = initialMarkup.match(/<p role="alert"[^>]*>[^<]+<\/p>/)?.[0]
      expect(initialAlert).toBeDefined()
      const liveSwitch = pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')
      expect(liveSwitch).toMatchObject({ checked: true, disabled: false })
      liveSwitch!.onChange()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))

      expect(pageMocks.setSetting).toHaveBeenCalledExactlyOnceWith('systemAudio.liveRecognitionEnabled', false)
      pageMocks.switchProps.length = 0
      pageMocks.stateCursor = 0
      const savedMarkup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
      expect(pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition'))
        .toMatchObject({ checked: false, disabled: false })
      for (const markup of [initialMarkup, savedMarkup]) {
        expect(markup).toContain(initialAlert!)
        const startButton = [...markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
          .find(([buttonMarkup]) => buttonMarkup.includes('Start subtitles'))?.[0]
        expect(startButton).toContain('disabled=""')
      }
    } finally {
      vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    }
  })

  it('keeps the live switch disabled until its saved value has loaded', async () => {
    let persistedLiveRecognition = false
    let resolveLiveRecognitionLoad!: (value: boolean) => void
    const savedLiveRecognitionLoad = new Promise<boolean>((resolve) => {
      resolveLiveRecognitionLoad = resolve
    })

    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    pageMocks.getSetting.mockReset()
    pageMocks.getSetting.mockImplementation((key: string, fallback: unknown) => (
      key === 'systemAudio.liveRecognitionEnabled' ? savedLiveRecognitionLoad : Promise.resolve(getDefault(key, fallback))
    ))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockReset()
    pageMocks.setSetting.mockImplementation(async (key: string, value: unknown) => {
      if (key === 'systemAudio.liveRecognitionEnabled') persistedLiveRecognition = value as boolean
    })

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const liveSwitchDuringLoad = pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')

    expect(liveSwitchDuringLoad).toMatchObject({ checked: false, disabled: true })
    liveSwitchDuringLoad?.onChange()
    expect(pageMocks.setSetting).not.toHaveBeenCalled()

    resolveLiveRecognitionLoad(false)
    await Promise.resolve()
    await Promise.resolve()

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    const markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const liveSwitchMarkup = [...markup.matchAll(/<button\b[^>]*role="switch"[^>]*>[\s\S]*?<\/button>/g)]
      .map(([switchMarkup]) => switchMarkup)
      .find((switchMarkup) => switchMarkup.includes('Live computer-audio recognition'))

    expect(liveSwitchMarkup).toContain(`aria-checked="${persistedLiveRecognition}"`)
    expect(pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')?.disabled).toBe(false)
  })

  it('does not write the default value while the saved live setting is still loading', async () => {
    const persistedLiveRecognition = true
    let resolveLiveRecognitionLoad!: (value: boolean) => void
    const savedLiveRecognitionLoad = new Promise<boolean>((resolve) => {
      resolveLiveRecognitionLoad = resolve
    })
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    pageMocks.getSetting.mockReset()
    pageMocks.getSetting.mockImplementation((key: string, fallback: unknown) => (
      key === 'systemAudio.liveRecognitionEnabled' ? savedLiveRecognitionLoad : Promise.resolve(getDefault(key, fallback))
    ))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockReset().mockResolvedValue(undefined)

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const liveSwitchDuringLoad = pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')

    expect(liveSwitchDuringLoad).toMatchObject({ checked: false, disabled: true })
    liveSwitchDuringLoad?.onChange()
    expect(pageMocks.setSetting).not.toHaveBeenCalled()
    resolveLiveRecognitionLoad(persistedLiveRecognition)
    await Promise.resolve()
    await Promise.resolve()

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    const markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const liveSwitchMarkup = [...markup.matchAll(/<button\b[^>]*role="switch"[^>]*>[\s\S]*?<\/button>/g)]
      .map(([switchMarkup]) => switchMarkup)
      .find((switchMarkup) => switchMarkup.includes('Live computer-audio recognition'))
    const visibleLiveRecognition = liveSwitchMarkup?.match(/aria-checked="(true|false)"/)?.[1]

    expect(visibleLiveRecognition).toBe(String(persistedLiveRecognition))
  })

  it('disables the live switch and keeps the saved value visible until a write succeeds', async () => {
    let completeWrite!: () => void
    const write = new Promise<void>((resolve) => { completeWrite = resolve })
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => getDefault(key, fallback))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockReset().mockReturnValue(write)
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.stateCursor = 0
    pageMocks.switchProps.length = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')?.onChange()

    pageMocks.stateCursor = 0
    pageMocks.switchProps.length = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    const pendingSwitch = pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')
    expect(pendingSwitch).toMatchObject({ checked: false, disabled: true })
    pendingSwitch?.onChange()
    expect(pageMocks.setSetting).toHaveBeenCalledTimes(1)

    completeWrite()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    pageMocks.stateCursor = 0
    pageMocks.switchProps.length = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition'))
      .toMatchObject({ checked: true, disabled: false })
  })

  it('clears a live-setting write error only after a later write succeeds', async () => {
    let completeSuccessfulWrite!: () => void
    const successfulWritePending = new Promise<void>((resolve) => {
      completeSuccessfulWrite = resolve
    })

    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => (
      key === 'systemAudio.liveRecognitionEnabled' ? false : getDefault(key, fallback)
    ))
    pageMocks.getPromptPresets.mockResolvedValue([])
    pageMocks.setSetting.mockReset()
      .mockRejectedValueOnce(new Error('write failed'))
      .mockReturnValueOnce(successfulWritePending)

    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    openSettingsDialog(CONFIGURE_CAPTIONS)

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')?.onChange()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    let markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(markup).toMatch(/<p role="alert"[^>]*>[^<]+<\/p>/)

    pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition')?.onChange()
    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(markup).toMatch(/<p role="alert"[^>]*>[^<]+<\/p>/)

    completeSuccessfulWrite()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
    expect(markup).not.toMatch(/<p role="alert"/)
  })

  it('keeps the live original separate from the settled source and caption on the page', () => {
    const current = systemAudioSession.getSnapshot()
    const snapshot = {
      ...current,
      liveRecognition: true,
      liveOriginal: 'Current live phrase',
      source: 'Settled original',
      caption: 'Settled translation',
    }
    const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue(snapshot)

    try {
      const markup = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))
      const liveIndex = markup.indexOf('Current live phrase')
      const settledIndex = markup.indexOf('Settled original')

      expect(markup).toContain('Live original')
      expect(liveIndex).toBeGreaterThan(-1)
      expect(settledIndex).toBeGreaterThan(liveIndex)
      expect(markup).toContain('Settled translation')
      expect(markup.match(/aria-live="polite"/g)).toHaveLength(2)
    } finally {
      getSnapshot.mockRestore()
    }
  })
})

describe('settings rows and dialogs', () => {
  const page = () => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SystemAudio)))

  async function renderRows(
    settings: Record<string, unknown> = {},
    presets: PromptPreset[] = [],
    options: { rejectSettings?: string[]; pendingSettings?: Record<string, Promise<unknown>> } = {},
  ) {
    pageMocks.effects.length = 0
    pageMocks.switchProps.length = 0
    pageMocks.buttonProps.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    pageMocks.getSetting.mockReset().mockImplementation(async (key: string, fallback: unknown) => {
      if (options.rejectSettings?.includes(key)) throw new Error('store unavailable')
      const pending = options.pendingSettings?.[key]
      if (pending) return pending
      return key in settings ? settings[key] : getDefault(key, fallback)
    })
    pageMocks.getPromptPresets.mockResolvedValue(presets)
    pageMocks.setSetting.mockReset().mockResolvedValue(undefined)
    vi.mocked(listSystemAudioDevices).mockResolvedValue([])
    pageMocks.selectProps.length = 0
    pageMocks.segmentedProps.length = 0
    const beforeLoad = page()
    pageMocks.effects[0]?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    pageMocks.stateCursor = 0
    // Keep the spy on the loaded render: the first pass still shows the pre-load defaults, and a
    // switch lookup must not match its stale props.
    pageMocks.switchProps.length = 0
    pageMocks.selectProps.length = 0
    pageMocks.segmentedProps.length = 0
    return { beforeLoad, loaded: page() }
  }

  it('offers per-page recognition and translation services and persists the choice', async () => {
    const otherAsr: AsrProfile = {
      id: 'doubao-account',
      provider: 'doubao_v2',
      model: 'Doubao-Seed-ASR-2.0',
      apiKey: 'doubao-key',
      appId: '',
      console: 'new',
      otherKey: '',
      workspaceId: '',
      omniPrompt: '',
    }
    const firstAi: AiProfile = {
      id: 'ai-openai',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai',
      model: 'gpt-4o-mini',
    }
    const secondAi: AiProfile = {
      id: 'ai-openrouter',
      provider: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or',
      model: 'openai/gpt-transcribe',
    }
    pageMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [
        {
          id: 'deepgram-account',
          provider: 'deepgram',
          model: 'nova-3',
          apiKey: 'key',
          appId: '',
          console: 'new',
          otherKey: '',
          workspaceId: '',
          omniPrompt: '',
        },
        otherAsr,
      ],
      activeId: 'deepgram-account',
    })
    pageMocks.loadAiProfiles.mockResolvedValue({ profiles: [firstAi, secondAi], activeId: firstAi.id })

    const { loaded } = await renderRows()
    expect(loaded).toContain('Recognition engine')
    expect(loaded).toContain('Translation service')

    const mode = pageMocks.segmentedProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label')
    expect(mode?.options?.map((option) => option.value)).toEqual(['', 'local', 'cloud'])
    expect(mode?.value).toBe('')
    const ai = pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-ai-provider-label')
    expect(ai?.options?.map((option) => option.value)).toEqual(['', 'ai-openai', 'ai-openrouter'])
    expect(ai?.options?.[0]?.label).toContain('gpt-4o-mini')

    mode?.onChange('cloud')
    pageMocks.stateCursor = 0
    pageMocks.selectProps.length = 0
    pageMocks.segmentedProps.length = 0
    page()
    const asr = pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label')
    expect(asr?.options?.map((option) => option.value)).toEqual(['deepgram-account', 'doubao-account'])
    expect(asr?.options?.[0]?.label).toContain('Deepgram')

    asr?.onChange(otherAsr.id)
    ai?.onChange(secondAi.id)

    expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrProfileId', otherAsr.id)
    expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.aiProfileId', secondAi.id)

    const start = vi.spyOn(systemAudioSession, 'start').mockResolvedValue()
    try {
      pageMocks.stateCursor = 0
      pageMocks.buttonProps.length = 0
      page()
      const startButton = pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Start subtitles'))
      startButton?.onClick?.()
      expect(start).toHaveBeenCalledWith(expect.objectContaining({
        asrProfileId: otherAsr.id,
        aiProfileId: secondAi.id,
      }))
    } finally {
      start.mockRestore()
    }
  })

  it('keeps Start disabled until the saved provider choices resolve', async () => {
    let resolveAsr!: (value: { profiles: AsrProfile[]; activeId: string }) => void
    const asrPending = new Promise<{ profiles: AsrProfile[]; activeId: string }>((resolve) => {
      resolveAsr = resolve
    })
    pageMocks.loadAsrProfiles.mockReturnValueOnce(asrPending)
    pageMocks.loadAiProfiles.mockResolvedValue({ profiles: [], activeId: '' })

    const { loaded } = await renderRows()
    const startBefore = pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Start subtitles'))
    expect(startBefore?.disabled).toBe(true)
    expect(loaded).toContain('Loading recognition and translation services')

    resolveAsr({ profiles: [], activeId: '' })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    pageMocks.stateCursor = 0
    pageMocks.buttonProps.length = 0
    page()

    expect(pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Start subtitles'))?.disabled)
      .toBe(false)
  })

  it('surfaces a provider-choice load failure and retries it before enabling Start', async () => {
    pageMocks.loadAsrProfiles.mockRejectedValueOnce(new Error('asr load failed'))
    pageMocks.loadAiProfiles.mockResolvedValue({ profiles: [], activeId: '' })

    const { loaded } = await renderRows()
    expect(loaded).toContain('Could not load the subtitle service choices')
    const startBefore = pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Start subtitles'))
    expect(startBefore?.disabled).toBe(true)
    const retry = pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Retry'))
    expect(retry).toBeDefined()

    pageMocks.loadAsrProfiles.mockResolvedValueOnce({ profiles: [], activeId: '' })
    retry?.onClick?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    pageMocks.stateCursor = 0
    pageMocks.buttonProps.length = 0
    const markup = page()

    expect(markup).not.toContain('Could not load the subtitle service choices')
    expect(pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Start subtitles'))?.disabled)
      .toBe(false)
  })

  it('disables provider pickers while a retry reload is pending', async () => {
    const aiProfile: AiProfile = {
      id: 'ai-openai',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai',
      model: 'gpt-4o-mini',
    }
    pageMocks.loadAsrProfiles.mockRejectedValueOnce(new Error('asr load failed'))
    pageMocks.loadAiProfiles.mockResolvedValue({ profiles: [aiProfile], activeId: aiProfile.id })

    await renderRows()
    const retry = pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Retry'))
    expect(retry).toBeDefined()

    let resolveAsr!: (value: { profiles: AsrProfile[]; activeId: string }) => void
    pageMocks.loadAsrProfiles.mockReturnValueOnce(new Promise((resolve) => { resolveAsr = resolve }))
    retry?.onClick?.()

    pageMocks.selectProps.length = 0
    pageMocks.stateCursor = 0
    page()

    expect(pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-ai-provider-label'))
      .toMatchObject({ disabled: true })

    resolveAsr({ profiles: [], activeId: '' })
  })

  it('resets and persists saved provider IDs that are absent from the loaded profiles', async () => {
    const aiProfile: AiProfile = {
      id: 'ai-openai',
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai',
      model: 'gpt-4o-mini',
    }
    pageMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [{ ...emptyAsrProfile('deepgram'), id: 'deepgram-account', model: 'nova-3', apiKey: 'key' }],
      activeId: 'deepgram-account',
    })
    pageMocks.loadAiProfiles.mockResolvedValue({ profiles: [aiProfile], activeId: aiProfile.id })

    await renderRows({
      'systemAudio.asrProfileId': 'deleted-asr',
      'systemAudio.aiProfileId': 'deleted-ai',
    })

    expect(pageMocks.segmentedProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label')?.value).toBe('')
    expect(pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-ai-provider-label')?.value).toBe('')
    expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrProfileId', '')
    expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.aiProfileId', '')
  })

  it('gates live recognition by the page-selected profile, not the global active one', async () => {
    const deepgram = {
      ...emptyAsrProfile('deepgram'),
      id: 'deepgram-account',
      apiKey: 'deepgram-key',
    }
    const doubao = {
      ...emptyAsrProfile('doubao_v2'),
      id: 'doubao-account',
      apiKey: 'doubao-key',
    }
    pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [deepgram, doubao], activeId: deepgram.id })

    await renderRows({
      'systemAudio.asrProfileId': doubao.id,
      'systemAudio.liveRecognitionEnabled': true,
    })
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    const markup = page()

    expect(pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label')?.value)
      .toBe(doubao.id)
    expect(markup).not.toContain('Live computer-audio recognition')
    expect(pageMocks.switchProps.some(({ label }) => label === 'Live computer-audio recognition')).toBe(false)
  })

  it('forces the live switch on and locked for a selected Flux profile', async () => {
    const flux = { ...emptyAsrProfile('deepgram_flux'), id: 'flux-account', apiKey: 'flux-key' }
    pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [flux], activeId: flux.id })

    const { loaded } = await renderRows({
      'systemAudio.asrProfileId': flux.id,
      'systemAudio.liveRecognitionEnabled': false,
    })
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.switchProps.length = 0
    pageMocks.stateCursor = 0
    const markup = page()

    expect(pageMocks.switchProps.find(({ label }) => label === 'Live computer-audio recognition'))
      .toMatchObject({ checked: true, disabled: true })
    expect(markup).toMatch(/Deepgram Flux is for live subtitles only/i)
    expect(loaded).toContain('live recognition')
    expect(pageMocks.setSetting).not.toHaveBeenCalledWith('systemAudio.liveRecognitionEnabled', expect.anything())
  })

  it('shows the Flux source-language warning and disables Start for Ukrainian input', async () => {
    pageMocks.sourceLanguage = 'uk'
    const flux = { ...emptyAsrProfile('deepgram_flux'), id: 'flux-account', apiKey: 'flux-key' }
    pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [flux], activeId: flux.id })

    await renderRows({ 'systemAudio.asrProfileId': flux.id })
    openSettingsDialog(CONFIGURE_CAPTIONS)
    pageMocks.buttonProps.length = 0
    pageMocks.stateCursor = 0
    const markup = page()

    expect(markup).toMatch(/Flux.*Russian|Flux.*мов/i)
    expect(pageMocks.buttonProps.find(({ children }) => JSON.stringify(children).includes('Start subtitles'))?.disabled)
      .toBe(true)
  })

  it('keeps the page provider pickers visible but locked during a session', async () => {
    pageMocks.loadAiProfiles.mockResolvedValue({
      profiles: [{
        id: 'ai-openai',
        provider: 'openai',
        apiUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-openai',
        model: 'gpt-4o-mini',
      }],
      activeId: 'ai-openai',
    })
    await renderRows()
    const current = systemAudioSession.getSnapshot()
    const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue({ ...current, state: 'listening' })
    try {
      pageMocks.stateCursor = 0
      pageMocks.selectProps.length = 0
      pageMocks.segmentedProps.length = 0
      page()

      expect(pageMocks.segmentedProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label'))
        .toMatchObject({ disabled: true })
      expect(pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-ai-provider-label'))
        .toMatchObject({ disabled: true })
    } finally {
      getSnapshot.mockRestore()
    }
  })

  it('keeps every dialog closed and the row summaries empty until the saved values have loaded', async () => {
    const { beforeLoad, loaded } = await renderRows()

    for (const markup of [beforeLoad, loaded]) {
      expect(markup).toContain('aria-label="Configure captions"')
      expect(markup).toContain('aria-label="Configure saving subtitles"')
      expect(markup).toContain('aria-label="Configure diagnostics"')
      expect(markup).not.toContain('role="dialog"')
    }
    expect(beforeLoad).not.toContain('Up to ')
    expect(loaded).toContain('Up to 6s · translation only')
    expect(diagnosticsRow(beforeLoad)).not.toContain('>Off<')
    expect(diagnosticsRow(loaded)).toContain('>Off<')
  })

  it('marks the page title with the shared alpha badge', async () => {
    const { loaded } = await renderRows()

    const titleStart = loaded.indexOf('Translate computer audio')
    expect(titleStart).toBeGreaterThan(-1)
    const title = loaded.slice(titleStart, loaded.indexOf('</h1>', titleStart))
    expect(title).toContain('<svg')
    expect(title).toContain('sr-only">Alpha<')
  })

  it('summarises what will run: original above translation and live recognition', async () => {
    vi.mocked(getSystemAudioDualSubtitles).mockResolvedValueOnce(true)
    const { loaded } = await renderRows({ 'systemAudio.liveRecognitionEnabled': true })

    expect(loaded).toContain('Up to 6s · original above translation · live recognition')
  })

  it('reports recognition-only mode and leaves out live recognition the profile cannot offer', async () => {
    vi.mocked(getSystemAudioDualSubtitles).mockResolvedValueOnce(true)
    pageMocks.loadAsrProfiles.mockResolvedValue({
      profiles: [{ ...emptyAsrProfile('doubao_v2'), id: 'doubao-account', model: 'Doubao-Seed-ASR-2.0', apiKey: 'key' }],
      activeId: 'doubao-account',
    })
    const { loaded } = await renderRows({
      'systemAudio.asrOnlyTest': true,
      'systemAudio.liveRecognitionEnabled': true,
    })

    expect(loaded).toContain('Up to 6s · recognition only')
    expect(loaded).not.toContain('original above translation')
    expect(loaded).not.toContain('live recognition')
  })

  it('opens the captions dialog from its row button', async () => {
    await renderRows()

    openSettingsDialog(CONFIGURE_CAPTIONS)
    const markup = page()
    expect(markup).toContain('role="dialog" aria-label="Captions"')
    expect(markup).toContain('Maximum caption length')
    expect(markup).not.toContain('Journal folder')
  })

  it('opens the saving dialog from its row button, which belongs to the saving component', async () => {
    await renderRows()

    openSettingsDialog(CONFIGURE_SAVING)
    const markup = page()
    expect(markup).toContain('role="dialog" aria-label="Saving subtitles"')
    expect(markup).toContain('Journal folder')
    expect(markup).not.toContain('Maximum caption length')
  })

  it('opens the diagnostics dialog from its row button instead of expanding the page', async () => {
    await renderRows()

    openSettingsDialog(CONFIGURE_DIAGNOSTICS)
    const markup = page()
    expect(markup).toContain('role="dialog" aria-label="Diagnostics"')
    expect(markup).toContain('Pipeline debug')
    expect(markup).toContain('Recognition-only test mode')
    expect(markup).not.toContain('Maximum caption length')
    expect(markup).not.toContain('Journal folder')
  })

  it('names the diagnostics that are on in the row summary without opening the dialog', async () => {
    const { loaded } = await renderRows({
      'systemAudio.debugPipeline': true,
      'systemAudio.asrOnlyTest': true,
      'systemAudio.deepgramLeadingContext': true,
    })

    expect(loaded).not.toContain('role="dialog"')
    expect(diagnosticsRow(loaded)).toContain('>Pipeline debug · Recognition-only test · Deepgram overlap<')
  })

  it('does not take the saving settings into the page-level alert or its load', async () => {
    const { loaded } = await renderRows()

    expect(loaded).not.toMatch(/<p role="alert"/)
    const settingCalls = pageMocks.getSetting.mock.calls
    expect(settingCalls.some(([key]) => key === 'systemAudio.transcriptEnabled')).toBe(false)
    expect(settingCalls.some(([key]) => key === 'systemAudio.transcriptDir')).toBe(false)
  })

  it('renders the idle session bar with the mode badge inside the header', async () => {
    const { loaded } = await renderRows()

    const header = loaded.slice(loaded.indexOf('<header'), loaded.indexOf('</header>'))
    expect(header).toContain('Cloud API mode')
    for (const text of [
      'Output device',
      'Audio language',
      'Translation language',
      'Start subtitles',
      'Dictation available',
      'Microphone dictation is unavailable while subtitles run.',
    ]) {
      expect(loaded).toContain(text)
    }
    expect(loaded).not.toContain('Locked while subtitles run')
  })

  it('locks the running session into a status row and read-only chips', async () => {
    const presets: PromptPreset[] = [{ id: 'translate_uk', name: 'x', systemPrompt: 'x', builtin: true }]
    await renderRows({ 'systemAudio.targetLanguage': 'uk' }, presets)
    const current = systemAudioSession.getSnapshot()
    const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue({ ...current, state: 'listening' })

    try {
      pageMocks.stateCursor = 0
      const markup = page()
      expect(markup).toContain('Listening to computer audio')
      expect(markup).toContain('Pause')
      expect(markup).toContain('Stop and return to dictation')
      expect(markup).toContain('Locked while subtitles run')
      expect(markup).toContain('System default device (resolved at session start)')
      expect(markup).toContain('class="shrink-0">Auto<')
      expect(markup).toContain('class="shrink-0">Ukrainian<')
      expect(markup).not.toContain('Translate to Ukrainian')
      expect(markup).not.toContain('Start subtitles')
      expect(markup).not.toContain('id="subtitle-output-label"')
    } finally {
      getSnapshot.mockRestore()
    }
  })

  it('leaves the session chips out until the saved values have loaded', () => {
    pageMocks.effects.length = 0
    pageMocks.stateValues.length = 0
    pageMocks.stateCursor = 0
    const current = systemAudioSession.getSnapshot()
    const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue({ ...current, state: 'listening' })

    try {
      const markup = page()
      expect(markup).toContain('Locked while subtitles run')
      expect(markup).not.toContain('System default device (resolved at session start)')
      expect(markup).not.toContain('class="shrink-0">Auto<')
    } finally {
      getSnapshot.mockRestore()
    }
  })

  it('shows recognition only in the language chip when the test mode is on', async () => {
    const presets: PromptPreset[] = [{ id: 'translate_uk', name: 'x', systemPrompt: 'x', builtin: true }]
    await renderRows({ 'systemAudio.targetLanguage': 'uk', 'systemAudio.asrOnlyTest': true }, presets)
    const current = systemAudioSession.getSnapshot()
    const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue({ ...current, state: 'listening' })

    try {
      pageMocks.stateCursor = 0
      const markup = page()
      expect(markup).toContain('>recognition only<')
      expect(markup).not.toContain('>Ukrainian<')
    } finally {
      getSnapshot.mockRestore()
    }
  })

  it('shows a lock instead of a chevron on the settings rows while a session runs', async () => {
    const { loaded } = await renderRows()
    for (const label of [CONFIGURE_CAPTIONS, CONFIGURE_SAVING]) {
      expect(settingsRow(loaded, label)).toContain('lucide-chevron-right')
      expect(settingsRow(loaded, label)).not.toContain('lucide-lock')
    }

    const current = systemAudioSession.getSnapshot()
    const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue({ ...current, state: 'listening' })
    try {
      pageMocks.stateCursor = 0
      const markup = page()
      for (const label of [CONFIGURE_CAPTIONS, CONFIGURE_SAVING]) {
        expect(settingsRow(markup, label)).toContain('lucide-lock')
        expect(settingsRow(markup, label)).not.toContain('lucide-chevron-right')
      }
      // The pipeline trace switch stays editable during a session, so this row is not locked as a whole.
      expect(diagnosticsRow(markup)).toContain('lucide-chevron-right')
      expect(diagnosticsRow(markup)).not.toContain('lucide-lock')
    } finally {
      getSnapshot.mockRestore()
    }
  })

  describe('experimental Deepgram overlap switch', () => {
    const LABEL = 'subtitle-diagnostics-overlap-label'
    const SETTING = 'systemAudio.deepgramLeadingContext'
    const switchByLabel = (labelId: string) => pageMocks.switchProps.find((props) => props.labelledBy === labelId)
    // The switches live in the diagnostics dialog, so every lookup first opens it through its row.
    async function renderWithDiagnosticsOpen(settings: Record<string, unknown> = {}) {
      const rendered = await renderRows(settings)
      openSettingsDialog(CONFIGURE_DIAGNOSTICS)
      pageMocks.switchProps.length = 0
      return { ...rendered, opened: page() }
    }

    it('is off by default, enabled for editing, and absent while the diagnostics dialog is closed', async () => {
      expect(getDefault(SETTING)).toBe(false)
      const { loaded, opened } = await renderWithDiagnosticsOpen()

      expect(loaded).not.toContain('Deepgram only: each fragment also gets the last second of the previous one')
      expect(opened).toContain('Deepgram only: each fragment also gets the last second of the previous one')
      expect(switchByLabel(LABEL)).toMatchObject({ checked: false, disabled: false })
      expect(pageMocks.setSetting).not.toHaveBeenCalled()
    })

    it('is hidden for an engine that cannot accept leading context', async () => {
      pageMocks.loadAsrProfiles.mockResolvedValue({
        profiles: [{ ...emptyAsrProfile('doubao_v2'), id: 'doubao-account', model: 'Doubao-Seed-ASR-2.0', apiKey: 'key' }],
        activeId: 'doubao-account',
      })

      const { opened } = await renderWithDiagnosticsOpen()

      // The dialog is open (its other switch renders), so the missing switch is the engine gate and not a closed dialog.
      expect(switchByLabel('subtitle-diagnostics-debug-label')).toBeDefined()
      expect(opened).not.toContain('Experimental: Deepgram overlap')
      expect(opened).not.toContain('Deepgram only: each fragment also gets the last second')
      expect(switchByLabel(LABEL)).toBeUndefined()
    })

    it('is hidden outside the Cloud API engine even with a Deepgram profile saved', async () => {
      vi.mocked(getWorkMode).mockReturnValue('server')

      const { opened } = await renderWithDiagnosticsOpen()

      expect(switchByLabel('subtitle-diagnostics-debug-label')).toBeDefined()
      expect(opened).not.toContain('Experimental: Deepgram overlap')
      expect(switchByLabel(LABEL)).toBeUndefined()
    })

    it('does not name a saved value in the summary when its switch cannot be shown', async () => {
      pageMocks.loadAsrProfiles.mockResolvedValue({
        profiles: [{ ...emptyAsrProfile('doubao_v2'), id: 'doubao-account', model: 'Doubao-Seed-ASR-2.0', apiKey: 'key' }],
        activeId: 'doubao-account',
      })

      const { loaded } = await renderRows({ [SETTING]: true })

      expect(diagnosticsRow(loaded)).toContain('>Off<')
      expect(loaded).not.toContain('Deepgram overlap')
    })

    it('shows a saved "on" in the summary and in the dialog, which stays closed until opened', async () => {
      const { loaded, opened } = await renderWithDiagnosticsOpen({ [SETTING]: true })

      expect(pageMocks.getSetting).toHaveBeenCalledWith(SETTING)
      expect(loaded).not.toContain('role="dialog"')
      expect(diagnosticsRow(loaded)).toContain('>Deepgram overlap<')
      expect(opened).toContain('role="dialog" aria-label="Diagnostics"')
      expect(switchByLabel(LABEL)).toMatchObject({ checked: true, disabled: false })
    })

    it('saves the switch value when it is toggled', async () => {
      await renderWithDiagnosticsOpen()

      switchByLabel(LABEL)?.onChange()
      expect(pageMocks.setSetting).toHaveBeenCalledExactlyOnceWith(SETTING, true)
      pageMocks.stateCursor = 0
      pageMocks.switchProps.length = 0
      page()
      expect(switchByLabel(LABEL)).toMatchObject({ checked: true })

      switchByLabel(LABEL)?.onChange()
      expect(pageMocks.setSetting).toHaveBeenLastCalledWith(SETTING, false)
      expect(pageMocks.setSetting).toHaveBeenCalledTimes(2)
      pageMocks.stateCursor = 0
      pageMocks.switchProps.length = 0
      page()
      expect(switchByLabel(LABEL)).toMatchObject({ checked: false })
    })

    it('is locked while a subtitle session is active, because the session reads it at start', async () => {
      await renderWithDiagnosticsOpen({ [SETTING]: true })
      const current = systemAudioSession.getSnapshot()
      const getSnapshot = vi.spyOn(systemAudioSession, 'getSnapshot').mockReturnValue({ ...current, state: 'listening' })

      try {
        pageMocks.stateCursor = 0
        pageMocks.switchProps.length = 0
        page()
        expect(switchByLabel(LABEL)).toMatchObject({ checked: true, disabled: true })
        expect(switchByLabel('subtitle-diagnostics-asr-only-label')).toMatchObject({ disabled: true })
        // The trace switch only records diagnostics, so it stays available while a session runs.
        expect(switchByLabel('subtitle-diagnostics-debug-label')).toMatchObject({ disabled: false })
      } finally {
        getSnapshot.mockRestore()
      }
    })
  })

  describe('recognition engine choice', () => {
    const deepgram = { ...emptyAsrProfile('deepgram'), id: 'deepgram-account', model: 'nova-3', apiKey: 'key' }
    const localModels = [
      { id: 'sensevoice-small-gguf', name: 'SenseVoice Small' },
      { id: 'nemotron-asr-streaming-0.6b-gguf', name: 'Nemotron 3.5 ASR' },
    ]
    const asrSelect = () => pageMocks.selectProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label')
    const asrMode = () => pageMocks.segmentedProps.find((props) => props.labelledBy === 'subtitle-asr-provider-label')
    // The read-only line under the Auto tab names the engine that subtitles will follow.
    const engineFollowLine = (markup: string) =>
      markup.match(/bg-muted\/40 px-3 py-2 text-sm text-muted-foreground"><span class="truncate">([^<]*)<\/span>/)?.[1] ?? ''
    const startButton = () => {
      const buttons = pageMocks.buttonProps
        .filter(({ children }) => JSON.stringify(children).includes('Start subtitles'))
      return buttons[buttons.length - 1]
    }
    const rerender = () => {
      pageMocks.stateCursor = 0
      pageMocks.selectProps.length = 0
      pageMocks.segmentedProps.length = 0
      pageMocks.buttonProps.length = 0
      return page()
    }

    it.each(['cloud_api', 'local', 'server'] as const)(
      'offers the Local and Cloud tabs under the $mode engine',
      async (mode) => {
        vi.mocked(getWorkMode).mockReturnValue(mode)
        pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [deepgram], activeId: deepgram.id })
        pageMocks.loadSubtitleLocalModels.mockResolvedValue(localModels)

        const { loaded } = await renderRows()
        expect(loaded).toContain('Recognition engine')
        expect(startButton()?.disabled).toBe(false)
        expect(asrMode()?.value).toBe('')
        expect(asrMode()?.options?.map((option) => option.value)).toEqual(['', 'local', 'cloud'])
        expect(asrMode()?.options?.map((option) => option.label)).toEqual(['Auto', 'Local', 'Cloud'])

        asrMode()?.onChange('local')
        rerender()
        expect(asrSelect()?.value).toBe('nemotron-asr-streaming-0.6b-gguf')
        expect(asrSelect()?.options?.map((option) => option.value)).toEqual([
          'sensevoice-small-gguf',
          'nemotron-asr-streaming-0.6b-gguf',
        ])

        asrMode()?.onChange('cloud')
        rerender()
        expect(asrSelect()?.value).toBe(deepgram.id)
        expect(asrSelect()?.options?.map((option) => option.value)).toEqual([deepgram.id])
      },
    )

    it('shows the dictation model as the follow line under the Local engine', async () => {
      vi.mocked(getWorkMode).mockReturnValue('local')
      const { loaded } = await renderRows({ 'localAsr.modelId': 'sensevoice-small-gguf' })
      expect(asrMode()?.value).toBe('')
      expect(engineFollowLine(loaded)).toBe('SenseVoice Small')
    })

    it('shows the server mode as the follow line under the Server engine', async () => {
      vi.mocked(getWorkMode).mockReturnValue('server')
      const { loaded } = await renderRows()
      expect(asrMode()?.value).toBe('')
      expect(engineFollowLine(loaded)).toBe('Server mode')
    })

    it('disables Start for a saved local model that is not downloaded and writes nothing', async () => {
      pageMocks.loadSubtitleLocalModels.mockResolvedValue([{ id: 'other-model-gguf', name: 'Other Model' }])
      const { loaded } = await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      })

      expect(loaded).toContain('This model is not downloaded')
      expect(startButton()?.disabled).toBe(true)
      expect(asrMode()?.value).toBe('local')
      expect(asrSelect()?.value).toBe('sensevoice-small-gguf')
      expect(asrSelect()?.options?.some((option) => option.value === 'sensevoice-small-gguf')).toBe(true)
      expect(pageMocks.setSetting).not.toHaveBeenCalled()
    })

    it('disables Start and offers Retry when the model list fails for a saved local choice', async () => {
      pageMocks.loadSubtitleLocalModels.mockRejectedValue(new Error('model list down'))
      const { loaded } = await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      })

      expect(loaded).toContain('Could not check the downloaded models')
      expect(startButton()?.disabled).toBe(true)
      expect(pageMocks.buttonProps.some(({ children }) => JSON.stringify(children).includes('Retry'))).toBe(true)
      expect(asrMode()?.value).toBe('local')
      expect(asrSelect()?.value).toBe('sensevoice-small-gguf')
    })

    it('shows a failed cloud profile list and keeps Start enabled for a Local follow', async () => {
      vi.mocked(getWorkMode).mockReturnValue('local')
      pageMocks.loadAsrProfiles.mockRejectedValue(new Error('profile list down'))
      const { loaded } = await renderRows()

      expect(loaded).toContain('Could not load the subtitle service choices')
      expect(loaded).toContain('Retry')
      expect(startButton()?.disabled).toBe(false)
    })

    it('shows a failed model list and keeps Start enabled for a Cloud API follow', async () => {
      pageMocks.loadSubtitleLocalModels.mockRejectedValue(new Error('model list down'))
      const { loaded } = await renderRows()

      expect(loaded).toContain('Could not check the downloaded models')
      expect(loaded).toContain('Retry')
      expect(startButton()?.disabled).toBe(false)
    })

    it('lets the picker recover from a failed cloud list by choosing a local model', async () => {
      pageMocks.loadAsrProfiles.mockRejectedValue(new Error('profile list down'))
      pageMocks.loadSubtitleLocalModels.mockResolvedValue([{ id: 'sensevoice-small-gguf', name: 'SenseVoice Small' }])
      const { loaded } = await renderRows()

      expect(loaded).toContain('Could not load the subtitle service choices')
      expect(startButton()?.disabled).toBe(true)
      expect(asrMode()?.disabled).toBe(false)

      asrMode()?.onChange('local')
      rerender()
      expect(asrMode()?.value).toBe('local')
      expect(asrSelect()?.value).toBe('sensevoice-small-gguf')
      expect(startButton()?.disabled).toBe(false)
    })

    it('starts a Cloud API follow while the model list is still loading', async () => {
      const models = deferred<Array<{ id: string; name: string }>>()
      pageMocks.loadSubtitleLocalModels.mockReturnValue(models.promise)
      const { loaded } = await renderRows()

      expect(loaded).toContain('Start subtitles')
      expect(startButton()?.disabled).toBe(false)
      models.resolve([])
    })

    it('starts a Local follow while the cloud profile list is still loading', async () => {
      vi.mocked(getWorkMode).mockReturnValue('local')
      const profiles = deferred<{ profiles: AsrProfile[]; activeId: string }>()
      pageMocks.loadAsrProfiles.mockReturnValue(profiles.promise)
      const { loaded } = await renderRows()

      expect(loaded).toContain('Start subtitles')
      expect(startButton()?.disabled).toBe(false)
      profiles.resolve({ profiles: [], activeId: '' })
    })

    it('keeps Start disabled while the model list loads for a saved local choice', async () => {
      const models = deferred<Array<{ id: string; name: string }>>()
      pageMocks.loadSubtitleLocalModels.mockReturnValue(models.promise)
      await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      })

      expect(asrMode()?.value).toBe('local')
      expect(asrSelect()?.value).toBe('sensevoice-small-gguf')
      expect(startButton()?.disabled).toBe(true)
      models.resolve([])
    })

    it('shows one alert when the settings read and the list read fail together', async () => {
      pageMocks.loadAsrProfiles.mockRejectedValue(new Error('profile list down'))
      pageMocks.loadAiProfiles.mockRejectedValue(new Error('ai list down'))
      const { loaded } = await renderRows({}, [], { rejectSettings: ['systemAudio.asrEngine'] })

      const alerts = loaded.match(/Could not load the subtitle service choices/g) ?? []
      expect(alerts).toHaveLength(1)
      expect(pageMocks.buttonProps.some(({ children }) => JSON.stringify(children).includes('Retry'))).toBe(true)
    })

    it('handles a cloud list that fails before the saved settings arrive', async () => {
      const unhandledRejections: unknown[] = []
      const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason)
      const processEvents = Reflect.get(globalThis, 'process') as {
        on: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
        off: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
      }
      processEvents.on('unhandledRejection', onUnhandledRejection)
      try {
        vi.mocked(getWorkMode).mockReturnValue('local')
        const engine = deferred<string>()
        // A plain thenable: Vitest attaches handlers to a returned Promise, which would hide
        // the unhandled rejection; the real store returns its own promise.
        pageMocks.loadAsrProfiles.mockImplementation(() => {
          const failure = Promise.reject(new Error('profile list down'))
          return { then: failure.then.bind(failure) }
        })
        await renderRows({}, [], { pendingSettings: { 'systemAudio.asrEngine': engine.promise } })
        expect(unhandledRejections).toEqual([])

        engine.resolve('')
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        pageMocks.stateCursor = 0
        pageMocks.buttonProps.length = 0
        const settled = page()
        expect(settled).toContain('Could not load the subtitle service choices')
        expect(startButton()?.disabled).toBe(false)
      } finally {
        processEvents.off('unhandledRejection', onUnhandledRejection)
      }
    })

    it.each(['local', 'cloud_api', 'server'] as const)(
      'treats a stored cloud choice without a profile as following the %s engine',
      async (engine) => {
        vi.mocked(getWorkMode).mockReturnValue(engine)
        pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [deepgram], activeId: deepgram.id })
        pageMocks.loadSubtitleLocalModels.mockResolvedValue(localModels)
        const { loaded } = await renderRows({
          'systemAudio.asrEngine': 'cloud',
          'systemAudio.asrProfileId': '',
          'localAsr.modelId': 'sensevoice-small-gguf',
        })

        // A stored cloud choice without a profile stays on the Cloud tab, but the resolution
        // follows the Voice engine, which the mode badge still reports.
        expect(asrMode()?.value).toBe('cloud')
        expect(asrSelect()?.value).toBe('')
        const header = loaded.slice(loaded.indexOf('<header'), loaded.indexOf('</header>'))
        expect(header).toContain(engine === 'local' ? 'Local mode' : engine === 'server' ? 'Server mode' : 'Cloud API mode')
        if (engine === 'server') expect(startButton()?.disabled).toBe(false)
      },
    )

    it('treats a legacy saved profile under Local as following the dictation model', async () => {
      vi.mocked(getWorkMode).mockReturnValue('local')
      pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [deepgram], activeId: deepgram.id })
      const { loaded } = await renderRows({
        'systemAudio.asrProfileId': deepgram.id,
        'localAsr.modelId': 'sensevoice-small-gguf',
      })

      expect(asrMode()?.value).toBe('')
      expect(engineFollowLine(loaded)).toBe('SenseVoice Small')
    })

    it('hides the live and overlap switches for a local choice under Cloud API', async () => {
      pageMocks.loadSubtitleLocalModels.mockResolvedValue([{ id: 'sensevoice-small-gguf', name: 'SenseVoice Small' }])
      const { loaded } = await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
        'systemAudio.liveRecognitionEnabled': true,
        'systemAudio.deepgramLeadingContext': true,
      })

      const header = loaded.slice(loaded.indexOf('<header'), loaded.indexOf('</header>'))
      expect(header).toContain('Local mode')
      expect(asrMode()?.value).toBe('local')
      expect(asrSelect()?.value).toBe('sensevoice-small-gguf')

      openSettingsDialog(CONFIGURE_CAPTIONS)
      pageMocks.switchProps.length = 0
      pageMocks.stateCursor = 0
      const captions = page()
      expect(captions).toContain('Show original and translation')
      expect(pageMocks.switchProps.some(({ label }) => label === 'Live computer-audio recognition')).toBe(false)

      openSettingsDialog(CONFIGURE_DIAGNOSTICS)
      pageMocks.switchProps.length = 0
      pageMocks.stateCursor = 0
      const diagnostics = page()
      expect(diagnostics).toContain('Pipeline debug')
      expect(pageMocks.switchProps.some(({ labelledBy }) => labelledBy === 'subtitle-diagnostics-overlap-label')).toBe(false)
      expect(pageMocks.switchProps.some(({ labelledBy }) => labelledBy === 'subtitle-diagnostics-debug-label')).toBe(true)
    })

    it('blocks Start for an explicit engine choice on Server without an AI service', async () => {
      vi.mocked(getWorkMode).mockReturnValue('server')
      pageMocks.loadSubtitleLocalModels.mockResolvedValue([{ id: 'sensevoice-small-gguf', name: 'SenseVoice Small' }])
      const { loaded } = await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      })

      expect(loaded).toContain('translation runs through your own AI service')
      expect(startButton()?.disabled).toBe(true)
    })

    it('passes the Server AI gate in recognition-only mode', async () => {
      vi.mocked(getWorkMode).mockReturnValue('server')
      pageMocks.loadSubtitleLocalModels.mockResolvedValue([{ id: 'sensevoice-small-gguf', name: 'SenseVoice Small' }])
      const { loaded } = await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
        'systemAudio.asrOnlyTest': true,
      })

      expect(loaded).not.toContain('translation runs through your own AI service')
      expect(startButton()?.disabled).toBe(false)
    })

    it('writes the engine, profile and model when the picker changes', async () => {
      const doubao = { ...emptyAsrProfile('doubao_v2'), id: 'doubao-account', model: 'Doubao-Seed-ASR-2.0', apiKey: 'key' }
      pageMocks.loadSubtitleLocalModels.mockResolvedValue(localModels)
      pageMocks.loadAsrProfiles.mockResolvedValue({ profiles: [deepgram, doubao], activeId: deepgram.id })
      await renderRows()

      asrMode()?.onChange('local')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrEngine', 'local')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.localModelId', 'nemotron-asr-streaming-0.6b-gguf')

      pageMocks.setSetting.mockClear()
      rerender()
      expect(asrSelect()?.value).toBe('nemotron-asr-streaming-0.6b-gguf')
      asrSelect()?.onChange('sensevoice-small-gguf')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.localModelId', 'sensevoice-small-gguf')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrEngine', 'local')

      pageMocks.setSetting.mockClear()
      asrMode()?.onChange('cloud')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrProfileId', deepgram.id)
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrEngine', 'cloud')

      pageMocks.setSetting.mockClear()
      rerender()
      asrSelect()?.onChange(doubao.id)
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrProfileId', doubao.id)
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrEngine', 'cloud')

      pageMocks.setSetting.mockClear()
      asrMode()?.onChange('')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrEngine', '')
      expect(pageMocks.setSetting).toHaveBeenCalledWith('systemAudio.asrProfileId', '')
    })

    it('passes the saved engine and model to the session', async () => {
      pageMocks.loadSubtitleLocalModels.mockResolvedValue([{ id: 'sensevoice-small-gguf', name: 'SenseVoice Small' }])
      await renderRows({
        'systemAudio.asrEngine': 'local',
        'systemAudio.localModelId': 'sensevoice-small-gguf',
      })

      const start = vi.spyOn(systemAudioSession, 'start').mockResolvedValue()
      try {
        pageMocks.stateCursor = 0
        pageMocks.buttonProps.length = 0
        page()
        startButton()?.onClick?.()
        expect(start).toHaveBeenCalledWith(expect.objectContaining({
          asrEngine: 'local',
          asrProfileId: '',
          localModelId: 'sensevoice-small-gguf',
        }))
      } finally {
        start.mockRestore()
      }
    })
  })
})
