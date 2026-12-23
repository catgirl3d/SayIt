import type { Meta, StoryObj } from '@storybook/react-vite'
import { fn } from 'storybook/test'
import { RecordingPlayButton } from './RecordingPlayButton'
import type { RecordingPlayback } from './useRecordingPlayback'

const idle: RecordingPlayback = {
  playing: false,
  loading: false,
  ready: false,
  currentTime: 0,
  duration: 65.4,
  playbackRate: 1,
  progress: 0,
  toggle: fn(async () => undefined),
  seek: fn(),
  changeRate: fn(),
}

const meta = {
  title: 'components/history/RecordingPlayButton',
  component: RecordingPlayButton,
  args: { playback: idle },
  parameters: { layout: 'centered' },
} satisfies Meta<typeof RecordingPlayButton>

export default meta
type Story = StoryObj<typeof meta>

export const Idle: Story = {}

export const Loading: Story = {
  args: { playback: { ...idle, loading: true } },
}

export const Playing: Story = {
  args: { playback: { ...idle, playing: true, ready: true } },
}

export const UnknownLength: Story = {
  args: { playback: { ...idle, duration: 0 } },
}
