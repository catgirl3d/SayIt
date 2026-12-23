// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  validate: null as null | ((value: string) => Promise<string | null>),
}))

vi.mock('@/services/store', () => ({
  deletePromptPreset: vi.fn(),
  getBuiltinPromptLanguage: vi.fn().mockResolvedValue('en'),
  getPromptPresets: vi.fn().mockResolvedValue([]),
  moveCustomPromptPreset: vi.fn(),
  getPresetShortcuts: vi.fn().mockResolvedValue({}),
  getSetting: mocks.getSetting,
  savePromptPreset: vi.fn(),
  setActivePresetId: vi.fn(),
  setBuiltinPromptLanguage: vi.fn(),
  setPresetShortcuts: vi.fn(),
}))
vi.mock('@/services/personalization/store', () => ({
  getAppPromptRules: vi.fn().mockResolvedValue([]),
  saveAppPromptRules: vi.fn(),
}))
vi.mock('@/services/recorder', () => ({
  refreshPreset: vi.fn(),
  refreshRecorderSettings: vi.fn(),
  setActivePresetCache: vi.fn(),
  setPromptPresetsCache: vi.fn(),
}))
vi.mock('@/services/bridge', () => ({
  notifyShortcutsChanged: vi.fn(),
}))
vi.mock('@/hooks/useActivePreset', () => ({
  useActivePreset: () => ({ id: 'intent', name: 'Intent cleanup' }),
}))
vi.mock('@/stores/activePreset', () => ({
  refreshActivePreset: vi.fn().mockResolvedValue(undefined),
  setActivePresetKnown: vi.fn(),
}))
vi.mock('../AIProofreadToggle', () => ({ default: () => null }))
vi.mock('../HotwordPromptInjectToggle', () => ({ default: () => null }))
vi.mock('../ContextAwareSection', () => ({ default: () => null }))
vi.mock('../AppPromptRulesSection', () => ({ default: () => null }))
vi.mock('../PromptPresetSection', () => ({
  default: (props: { validateShortcut: (value: string) => Promise<string | null> }) => {
    mocks.validate = props.validateShortcut
    return <div data-testid="prompt-preset-section" />
  },
}))

import AIInstructionsPage from '../AIInstructionsPage'

describe('AIInstructionsPage preset shortcut conflicts', () => {
  beforeEach(() => {
    mocks.validate = null
    mocks.getSetting.mockReset().mockImplementation(async (key: string) => {
      if (key === 'shortcutPTT') return 'ControlRight'
      if (key === 'shortcutHandsFree') return 'AltRight'
      if (key === 'shortcutAsk') return 'Control+K'
      if (key === 'shortcutTranslate') return 'Control+J'
      return ''
    })
  })

  it('rejects the translate combination in the preset shortcut validator', async () => {
    render(<AIInstructionsPage />)
    await waitFor(() => expect(mocks.validate).toBeTypeOf('function'))

    await expect(mocks.validate?.('CommandOrControl+J')).resolves.toBe(t('aiInstructions.conflictTranslate'))
  })

  it('rejects an Ask AI combination in the preset shortcut validator', async () => {
    render(<AIInstructionsPage />)
    await waitFor(() => expect(mocks.validate).toBeTypeOf('function'))

    const error = await mocks.validate?.('CommandOrControl+K')

    expect(error).toBe(t('aiInstructions.conflictAsk'))
    expect(mocks.getSetting).toHaveBeenCalledWith('shortcutAsk')
  })
})
