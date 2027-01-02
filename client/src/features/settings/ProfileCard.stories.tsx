import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { StatusChip } from '@/components/ui/status-chip'
import { ProfileCard } from './ProfileCard'

const meta = {
  title: 'settings/ProfileCard',
  component: ProfileCard,
} satisfies Meta<typeof ProfileCard>

export default meta
type Story = StoryObj<typeof meta>

const baseArgs = {
  active: false,
  onActivate: () => undefined,
  ariaLabel: 'Profile',
  title: 'Profile',
  subtitle: 'Model',
  statusChip: null,
  test: { ariaLabel: 'Test profile', onClick: () => undefined },
  edit: { ariaLabel: 'Edit profile', onClick: () => undefined },
  delete: { ariaLabel: 'Delete profile', onClick: () => undefined },
} satisfies Parameters<typeof ProfileCard>[0]

export const ActiveAvailable: Story = {
  args: baseArgs,
  render: () => (
    <div className="w-full max-w-sm">
      <ProfileCard
        active
        onActivate={() => undefined}
        ariaLabel="OpenAI transcription profile, available"
        title="OpenAI transcription"
        subtitle="gpt-4o-mini-transcribe"
        statusChip={<StatusChip tone="success">Available</StatusChip>}
        test={{ ariaLabel: 'Test OpenAI transcription', onClick: () => undefined }}
        edit={{ ariaLabel: 'Edit OpenAI transcription', onClick: () => undefined }}
        delete={{ ariaLabel: 'Delete OpenAI transcription', onClick: () => undefined }}
      >
        <p className="mt-1 text-[11px] leading-snug text-muted-foreground">Global endpoint · verified 420 ms ago</p>
      </ProfileCard>
    </div>
  ),
}

export const NeedsSetup: Story = {
  args: baseArgs,
  render: () => (
    <div className="w-full max-w-sm">
      <ProfileCard
        active={false}
        onActivate={() => undefined}
        ariaLabel="Qwen realtime profile, needs setup"
        title="Qwen realtime"
        subtitle="qwen3-asr-flash-realtime"
        actionsVisible
        statusChip={<StatusChip tone="warning">Needs setup</StatusChip>}
        test={{ ariaLabel: 'Test Qwen realtime', onClick: () => undefined }}
        edit={{ ariaLabel: 'Edit Qwen realtime', onClick: () => undefined }}
        delete={{ ariaLabel: 'Delete Qwen realtime', onClick: () => undefined }}
      >
        <p className="mt-1 text-[11px] leading-snug text-muted-foreground">The business workspace ID is still missing.</p>
      </ProfileCard>
    </div>
  ),
}

export const DisabledActions: Story = {
  args: baseArgs,
  render: () => (
    <div className="w-full max-w-sm">
      <ProfileCard
        active={false}
        onActivate={() => undefined}
        activateDisabled
        ariaLabel="Profile activation pending"
        title="DeepSeek"
        subtitle="deepseek-v4-flash"
        statusChip={<StatusChip tone="neutral">Testing</StatusChip>}
        test={{ ariaLabel: 'Test DeepSeek', onClick: () => undefined, disabled: true, spinning: true }}
        edit={{ ariaLabel: 'Edit DeepSeek', onClick: () => undefined, disabled: true }}
        delete={{ ariaLabel: 'Delete DeepSeek', onClick: () => undefined, disabled: true }}
      />
    </div>
  ),
}

export const WithSubtitleBadge: Story = {
  args: baseArgs,
  render: () => (
    <div className="w-full max-w-sm">
      <ProfileCard
        active={false}
        onActivate={() => undefined}
        ariaLabel="Deepgram Flux profile, connected"
        title="Deepgram Flux"
        subtitle="flux-general-multi-v1.5"
        subtitleBadge={(
          <span className="inline-flex items-center rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
            Subtitles only
          </span>
        )}
        statusChip={<StatusChip tone="success" hint="Verified 10m ago; recognition was not tested">OK</StatusChip>}
        test={{ ariaLabel: 'Test Deepgram Flux', onClick: () => undefined }}
        edit={{ ariaLabel: 'Edit Deepgram Flux', onClick: () => undefined }}
        delete={{ ariaLabel: 'Delete Deepgram Flux', onClick: () => undefined }}
      >
        <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground/80">
          $0.0078/min · Russian, Ukrainian, English, German, Chinese (Mandarin). For international accounts.
        </p>
      </ProfileCard>
    </div>
  ),
}

export const WithSubtitleBadgeNeedsSetup: Story = {
  args: baseArgs,
  render: () => (
    <div className="w-full max-w-sm">
      <ProfileCard
        active={false}
        onActivate={() => undefined}
        ariaLabel="Deepgram Flux profile, needs setup"
        title="Deepgram Flux"
        subtitle="flux-general-multi-v1.5"
        subtitleBadge={(
          <span className="inline-flex items-center rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
            Subtitles only
          </span>
        )}
        actionsVisible
        statusChip={<StatusChip tone="warning">Needs setup</StatusChip>}
        test={{ ariaLabel: 'Test Deepgram Flux', onClick: () => undefined }}
        edit={{ ariaLabel: 'Edit Deepgram Flux', onClick: () => undefined }}
        delete={{ ariaLabel: 'Delete Deepgram Flux', onClick: () => undefined }}
      >
        <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground/80">
          $0.0078/min · Russian, Ukrainian, English, German, Chinese (Mandarin). For international accounts.
        </p>
      </ProfileCard>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('Subtitles only', { exact: true })).toBeVisible()
    await expect(canvas.getByRole('button', { name: 'Edit Deepgram Flux' })).toBeVisible()
  },
}
