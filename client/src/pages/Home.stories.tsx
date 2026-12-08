import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import type { RemoteNotice } from '@/services/notice'
import { initRuntimeConfig } from '@/services/runtimeConfig'
import { getWorkMode, switchProvider } from '@/services/transcription'
import type { UsageSummary } from '@/types/usage'
import Home from './Home'

const usageSummary: UsageSummary = {
  takes: 42,
  totalChars: 18_420,
  totalDurationSec: 3_780,
  datedTakes: 42,
  datedChars: 18_420,
  maxDurationSec: 240,
  activeDays: 12,
  hourBuckets: Array.from({ length: 24 }, (_, hour) => (hour >= 9 && hour <= 17 ? 3 : 0)),
  apps: [{ key: 'code.exe', takes: 18, chars: 9_200 }],
  workModes: [{ key: 'local', takes: 30, chars: 12_600 }],
  promptPresets: [{ key: 'intent', takes: 28, chars: 11_400 }],
  firstUsedAt: Date.now() - 14 * 86_400_000,
  lastUsedAt: Date.now() - 15 * 60_000,
}

const serverNotice = {
  id: 'storybook-server-notice',
  level: 'warning',
  title: 'Scheduled service maintenance',
  body: 'Cloud recognition may be unavailable for a short period.',
  linkUrl: 'https://server.example/status',
  linkLabel: 'View service status',
  minVersion: '0.0.0',
  dismissible: false,
} satisfies RemoteNotice

const meta = {
  title: 'pages/Home',
  component: Home,
  parameters: {
    tauri: {
      commands: {
        append_debug_log: () => undefined,
        unload_local_model: () => undefined,
        doubao_stream_close: () => undefined,
        qwen_stream_close: () => undefined,
        qwen_audio_stream_close: () => undefined,
        deepgram_stream_close: () => undefined,
      },
    },
  },
  beforeEach: () => {
    const previousNotice = localStorage.getItem('__devNotice')
    localStorage.setItem('__devNotice', JSON.stringify({
      id: 'storybook-home-no-notice',
      level: 'info',
      title: 'Storybook fixture',
      minVersion: '999.0.0',
    }))
    return () => {
      if (previousNotice === null) localStorage.removeItem('__devNotice')
      else localStorage.setItem('__devNotice', previousNotice)
    }
  },
} satisfies Meta<typeof Home>

export default meta
type Story = StoryObj<typeof meta>

export const WithUsage: Story = {
  parameters: {
    tauri: {
      commands: {
        usage_summary: () => usageSummary,
      },
      settings: {
        shortcutHandsFree: 'AltRight',
        shortcutPTT: 'ControlRight',
        dismissedNoticeIds: [],
      },
    },
  },
}

export const ServerNotice: Story = {
  beforeEach: async () => {
    const previousMode = getWorkMode()
    if (previousMode !== 'server') await switchProvider('server')
    localStorage.removeItem('__devNotice')
    await initRuntimeConfig()
    return async () => {
      if (getWorkMode() !== previousMode) await switchProvider(previousMode)
    }
  },
  parameters: {
    network: {
      'https://server.example/api/notice': () => new Response(JSON.stringify(serverNotice), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    },
    tauri: {
      commands: {
        usage_summary: () => usageSummary,
        wait_for_backend_tls_ready: () => undefined,
      },
      settings: {
        shortcutHandsFree: 'AltRight',
        shortcutPTT: 'ControlRight',
        dismissedNoticeIds: [],
        backendBaseUrl: 'https://server.example',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(serverNotice.title, { exact: true })).toBeVisible()
  },
}

export const ServerNoticeHiddenOutsideServerMode: Story = {
  beforeEach: async () => {
    const previousMode = getWorkMode()
    if (previousMode !== 'local') await switchProvider('local')
    localStorage.removeItem('__devNotice')
    await initRuntimeConfig()
    return async () => {
      if (getWorkMode() !== previousMode) await switchProvider(previousMode)
    }
  },
  parameters: {
    network: {
      'https://server.example/api/notice': () => new Response(JSON.stringify(serverNotice), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    },
    tauri: {
      commands: {
        usage_summary: () => usageSummary,
        wait_for_backend_tls_ready: () => undefined,
      },
      settings: {
        shortcutHandsFree: 'AltRight',
        shortcutPTT: 'ControlRight',
        dismissedNoticeIds: [],
        backendBaseUrl: 'https://server.example',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByText(serverNotice.title, { exact: true })).toBeNull()
  },
}
