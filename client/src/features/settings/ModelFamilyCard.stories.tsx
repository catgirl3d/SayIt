import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { gigaamVariantModels } from '@/storybook/localModelFixtures'
import { ModelFamilyCard } from './ModelFamilyCard'
import type { ModelFamilyGroup, ModelVariantItem } from './modelFamilies'
import type { DownloadProgress, ModelInfo } from './localModeShared'

const v3 = gigaamVariantModels[1]
const v4 = gigaamVariantModels[0]

const group: ModelFamilyGroup<ModelInfo> = {
  id: 'gigaam',
  title: 'GigaAM',
  variants: [
    { model: v3, label: 'v3' },
    { model: v4, label: 'v4' },
  ],
  supportsBadgeLanguage: true,
}

const activeVariant: ModelVariantItem<ModelInfo> = group.variants[0]

const actions = {
  viewVariant: fn(),
  selectModel: fn(),
  download: fn(),
  retryWithOtherSource: fn(),
  requestDelete: fn(),
  openOfflineGuide: fn(),
}

const failedProgress: DownloadProgress = {
  model_id: v3.id,
  file_name: 'gigaam-v3-e2e-rnnt-Q8_0.gguf',
  downloaded_bytes: 0,
  total_bytes: 650 * 1024 * 1024,
  percent: 0,
  file_index: 0,
  file_count: 1,
  status: 'failed',
  error: 'network failure',
}

const meta = {
  title: 'settings/ModelFamilyCard',
  component: ModelFamilyCard,
  args: {
    group,
    activeVariant,
    badgeLanguage: 'ru',
    selectedModelId: v3.id,
    preloadingModelId: '',
    downloadedIds: new Set([v3.id]),
    progressById: {},
    alternateSourceLabel: null,
    actions,
  },
} satisfies Meta<typeof ModelFamilyCard>

export default meta
type Story = StoryObj<typeof meta>

export const MultipleVariants: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const tablist = await canvas.findByRole('tablist', { name: 'GigaAM variants' })
    await expect(within(tablist).getByRole('tab', { name: 'v3' })).toHaveAttribute('aria-selected', 'true')
    await expect(canvas.getByLabelText('Downloaded')).toBeVisible()

    await userEvent.click(within(tablist).getByRole('tab', { name: 'v4' }))
    await expect(actions.viewVariant).toHaveBeenCalledWith(v4.id)
  },
}

export const PreviouslyNewVariantHasNoNewBadge: Story = {
  args: {
    activeVariant: group.variants[1],
    selectedModelId: v4.id,
    downloadedIds: new Set([v4.id]),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByText('New')).not.toBeInTheDocument()
  },
}

export const FailedDownloadWithAlternateSource: Story = {
  args: {
    downloadedIds: new Set(),
    progressById: { [v3.id]: failedProgress },
    alternateSourceLabel: 'HF Mirror (faster in China)',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('button', { name: 'Retry using HF Mirror (faster in China)' })).toBeVisible()
    await expect(canvas.getByRole('button', { name: 'Download manually' })).toBeVisible()
  },
}
