import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, waitFor, within } from 'storybook/test'
import { fireEvent } from '@testing-library/react'
import { getTauriJournal, type TauriParameters } from '@/storybook/tauriMock'
import TrayMenu, { type TrayMenuSnapshot } from './TrayMenu'
import './tray-menu.css'

const BUILTIN_PRESETS: TrayMenuSnapshot['presets'] = [
  { id: 'intent', name: '', builtin: true },
  { id: 'faithful', name: '', builtin: true },
  { id: 'translate_uk', name: '', builtin: true },
  { id: 'translate_ru', name: '', builtin: true },
  { id: 'translate_en', name: '', builtin: true },
  { id: 'casual', name: '', builtin: true },
]

const defaultSnapshot: TrayMenuSnapshot = {
  enabled: true,
  presets: [
    ...BUILTIN_PRESETS.map((preset) => (
      preset.id === 'faithful' ? { ...preset, shortcut: 'Ctrl+Shift+1' } : preset
    )),
    { id: 'custom-meeting-notes', name: 'Meeting notes', builtin: false, shortcut: 'Alt+4' },
  ],
  activePresetId: 'translate_ru',
}

const fewSnapshot: TrayMenuSnapshot = {
  enabled: true,
  presets: [
    { id: 'intent', name: '', builtin: true },
    { id: 'faithful', name: '', builtin: true, shortcut: 'Ctrl+Shift+1' },
  ],
  activePresetId: 'faithful',
}

const manySnapshot: TrayMenuSnapshot = {
  enabled: true,
  presets: [
    ...BUILTIN_PRESETS,
    ...Array.from({ length: 10 }, (_, index) => ({
      id: `custom-preset-${index + 1}`,
      name: `Long custom preset name ${index + 1} that gets truncated in the menu`,
      builtin: false,
    })),
  ],
  activePresetId: 'custom-preset-10',
}

function trayTauri(snapshot: TrayMenuSnapshot): TauriParameters {
  return {
    commands: {
      get_tray_menu_snapshot: () => snapshot,
      toggle_tray_ai_enabled: () => !snapshot.enabled,
      tray_switch_preset: () => null,
      hide_tray_menu: () => null,
      show_main_from_tray: () => null,
      quit_from_tray: () => null,
    },
  }
}

const TRAY_MENU_WIDTH = 240
const TRAY_MENU_HEIGHT = 149

const meta = {
  title: 'tray/TrayMenu',
  component: TrayMenu,
  decorators: [
    (Story) => (
      <div style={{ width: TRAY_MENU_WIDTH, height: TRAY_MENU_HEIGHT }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TrayMenu>

export default meta
type Story = StoryObj<typeof meta>

export const Root: Story = {
  parameters: {
    tauri: trayTauri(defaultSnapshot),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    expect(await canvas.findByRole('menuitem', { name: 'Presets: Translate to Russian' })).toBeTruthy()
    expect(canvas.queryByRole('menuitemradio')).toBeNull()
  },
}

export const PresetPicker: Story = {
  parameters: {
    tauri: trayTauri(defaultSnapshot),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('menuitem', { name: 'Presets: Translate to Russian' }))

    expect((await canvas.findByRole('menuitemradio', { name: 'Translate to Russian' })).getAttribute('aria-checked')).toBe('true')
    expect(canvas.getByRole('menuitemradio', { name: 'Intent processing' }).getAttribute('aria-checked')).toBe('false')
    expect(canvas.getByText('Ctrl+Shift+1')).toBeVisible()
    expect(canvas.getByRole('menuitemradio', { name: /Faithful processing/ }).getAttribute('title')).toBe('Faithful processing (Ctrl+Shift+1)')

    fireEvent.click(canvas.getByRole('menuitemradio', { name: 'Intent processing' }))

    await waitFor(() => {
      const call = getTauriJournal().calls.find((entry) => entry.command === 'tray_switch_preset')
      expect(call).toBeTruthy()
      expect(call?.args).toEqual({ presetId: 'intent' })
    })
    expect(getTauriJournal().calls.some((entry) => entry.command === 'toggle_tray_ai_enabled')).toBe(false)
  },
}

export const ManyPresets: Story = {
  parameters: {
    tauri: trayTauri(manySnapshot),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('menuitem', { name: /^Presets: Long custom preset name 10/ }))

    const active = await canvas.findByRole('menuitemradio', { name: 'Long custom preset name 10 that gets truncated in the menu' })
    expect(active.getAttribute('aria-checked')).toBe('true')
    expect(canvas.getAllByRole('menuitemradio')).toHaveLength(16)
    expect(canvas.queryByRole('menuitem', { name: 'Quit' })).toBeNull()

    fireEvent.click(canvas.getByRole('menuitem', { name: 'Back' }))
    expect(await canvas.findByRole('menuitem', { name: 'Quit' })).toBeTruthy()
  },
}

export const FewPresets: Story = {
  parameters: {
    tauri: trayTauri(fewSnapshot),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('menuitem', { name: 'Presets: Faithful processing' }))

    const active = await canvas.findByRole('menuitemradio', { name: /Faithful processing/ })
    expect(active.getAttribute('aria-checked')).toBe('true')
    expect(canvas.getAllByRole('menuitemradio')).toHaveLength(2)
    expect(canvas.getByText('Ctrl+Shift+1')).toBeVisible()
  },
}

export const AiProcessingOff: Story = {
  parameters: {
    tauri: trayTauri({ ...defaultSnapshot, enabled: false }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const toggle = await canvas.findByRole('menuitemcheckbox')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(getTauriJournal().calls.some((entry) => entry.command === 'toggle_tray_ai_enabled')).toBe(true)
    })
    expect((await canvas.findByRole('menuitemcheckbox')).getAttribute('aria-checked')).toBe('true')
  },
}
