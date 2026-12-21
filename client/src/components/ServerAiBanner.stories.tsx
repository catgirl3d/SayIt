import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, waitFor, within } from 'storybook/test'
import { useLocation } from 'react-router-dom'
import { t } from '@/i18n'
import { getSetting } from '@/services/store'
import { getAiEnabled, setAiEnabled } from '@/stores/aiEnabled'
import {
  getRuntimeServerAiSource,
  setRuntimeServerAiSource,
} from '@/services/transcription/serverAiSource'
import {
  SERVER_AI_NOTICE_ID,
  getServerAiNoticeState,
  noteServerLlm,
  resetServerAiNoticeState,
} from '@/services/transcription/serverAiNotice'
import ServerAiBanner from './ServerAiBanner'

function LocationProbe() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

const meta = {
  title: 'components/ServerAiBanner',
  component: ServerAiBanner,
  parameters: {
    tauri: {
      settings: { dismissedNoticeIds: [] },
      commands: { set_tray_ai_enabled: () => null },
    },
  },
  decorators: [
    (Story) => (
      <div className="max-w-xl">
        <Story />
        <LocationProbe />
      </div>
    ),
  ],
  beforeEach: async () => {
    const previousAiEnabled = getAiEnabled()
    const previousSource = getRuntimeServerAiSource()
    resetServerAiNoticeState()
    await setAiEnabled(true)
    setRuntimeServerAiSource('managed')
    return async () => {
      resetServerAiNoticeState()
      setRuntimeServerAiSource(previousSource)
      await setAiEnabled(previousAiEnabled)
    }
  },
} satisfies Meta<typeof ServerAiBanner>

export default meta
type Story = StoryObj<typeof meta>

export const Visible: Story = {
  beforeEach: () => {
    noteServerLlm(false)
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(await canvas.findByText(t('serverAiBanner.title'))).toBeVisible()
    await expect(canvas.getByText(t('serverAiBanner.body'))).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: t('serverAiBanner.configure') }))
    await waitFor(() => expect(canvas.getByTestId('location')).toHaveTextContent('/ai-service'))
  },
}

export const DismissedOnClose: Story = {
  beforeEach: () => {
    noteServerLlm(false)
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(await canvas.findByText(t('serverAiBanner.title'))).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: t('notice.dismiss') }))
    await waitFor(() => expect(canvas.queryByText(t('serverAiBanner.title'))).toBeNull())
    await waitFor(async () => {
      const ids = await getSetting<string[]>('dismissedNoticeIds')
      expect(ids).toContain(SERVER_AI_NOTICE_ID)
    })
  },
}

export const HiddenWhenServerReportsAi: Story = {
  beforeEach: async () => {
    noteServerLlm(false)
    await waitFor(() => expect(getServerAiNoticeState().dismissed).toBe(false))
    noteServerLlm(true)
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(canvas.queryByText(t('serverAiBanner.title'))).toBeNull()
    await expect(canvas.queryByRole('button', { name: t('serverAiBanner.configure') })).toBeNull()
  },
}
