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
    ...BUILTIN_PRESETS,
    { id: 'custom-meeting-notes', name: 'Meeting notes', builtin: false },
  ],
  activePresetId: 'translate_ru',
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
      tray_set_menu_view: () => null,
      toggle_tray_ai_enabled: () => !snapshot.enabled,
      tray_switch_preset: () => null,
      hide_tray_menu: () => null,
      show_main_from_tray: () => null,
      quit_from_tray: () => null,
    },
  }
}

const meta = {
  title: 'tray/TrayMenu',
  component: TrayMenu,
  decorators: [
    (Story, context) => {
      const height = typeof context.parameters.trayHeight === 'number'
        ? context.parameters.trayHeight
        : 149
      return (
        <div style={{ width: 200, height }}>
          <Story />
        </div>
      )
    },
  ],
} satisfies Meta<typeof TrayMenu>

export default meta
type Story = StoryObj<typeof meta>

export const Root: Story = {
  parameters: {
    trayHeight: 149,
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
    trayHeight: 262,
    tauri: trayTauri(defaultSnapshot),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    fireEvent.click(await canvas.findByRole('menuitem', { name: 'Presets: Translate to Russian' }))

    expect((await canvas.findByRole('menuitemradio', { name: 'Translate to Russian' })).getAttribute('aria-checked')).toBe('true')
    expect(canvas.getByRole('menuitemradio', { name: 'Intent processing' }).getAttribute('aria-checked')).toBe('false')

    fireEvent.click(canvas.getByRole('menuitemradio', { name: 'Intent processing' }))

    await waitFor(() => {
      const call = getTauriJournal().calls.find((entry) => entry.command === 'tray_switch_preset')
      expect(call).toBeTruthy()
      expect(call?.args).toEqual({ presetId: 'intent' })
    })
    expect(getTauriJournal().calls.some((entry) => entry.command === 'tray_set_menu_view')).toBe(true)
    expect(getTauriJournal().calls.some((entry) => entry.command === 'toggle_tray_ai_enabled')).toBe(false)
  },
}

export const ManyPresets: Story = {
  parameters: {
    trayHeight: 292,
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
    await waitFor(() => {
      expect(getTauriJournal().calls.some((entry) => (
        entry.command === 'tray_set_menu_view' && (entry.args as { view?: string } | undefined)?.view === 'root'
      ))).toBe(true)
    })
  },
}

export const AiProcessingOff: Story = {
  parameters: {
    trayHeight: 149,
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
