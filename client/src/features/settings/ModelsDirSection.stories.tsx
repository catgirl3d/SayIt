import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import { ModelsDirSection } from './ModelsDirSection'
import type { ModelsDirInfo } from './localModeShared'

const info: ModelsDirInfo = {
  current: 'D:/SayIt/models',
  default_dir: 'C:/Users/Storybook/AppData/Local/SayIt/models',
  is_custom: true,
}

const onReload = fn(async () => {})
const onChanged = fn()
const setModelsDir = fn(() => undefined)

const meta = {
  title: 'settings/ModelsDirSection',
  component: ModelsDirSection,
  args: {
    info,
    onReload,
    onChanged,
  },
} satisfies Meta<typeof ModelsDirSection>

export default meta
type Story = StoryObj<typeof meta>

export const StorageLocation: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText('D:/SayIt/models', { exact: true })).toBeVisible()
    await expect(canvas.getByRole('button', { name: 'Change location' })).toBeVisible()
    await expect(canvas.getByRole('button', { name: 'Restore default' })).toBeVisible()
  },
}

export const ChangeLocationDialog: Story = {
  parameters: {
    tauri: {
      commands: {
        'plugin:dialog|open': () => 'D:/NewModels',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole('button', { name: 'Change location' }))
    const dialog = await body.findByRole('dialog', { name: 'Change model storage location' })
    await expect(await within(dialog).findByText('New location: D:/NewModels', { exact: true })).toBeVisible()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(body.queryByRole('dialog', { name: 'Change model storage location' })).toBeNull())
  },
}

export const ChangeLocationSuccess: Story = {
  parameters: {
    tauri: {
      commands: {
        'plugin:dialog|open': () => 'D:/NewModels',
        set_models_dir: setModelsDir,
      },
    },
  },
  play: async ({ canvasElement }) => {
    setModelsDir.mockClear()
    onReload.mockClear()
    onChanged.mockClear()

    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole('button', { name: 'Change location' }))
    const dialog = await body.findByRole('dialog', { name: 'Change model storage location' })

    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(body.queryByRole('dialog', { name: 'Change model storage location' })).toBeNull())
    await expect(setModelsDir).toHaveBeenCalledWith({ dir: 'D:/NewModels', moveExisting: true })
    await expect(onReload).toHaveBeenCalledTimes(1)
    await expect(onChanged).toHaveBeenCalledTimes(1)
  },
}

export const ChangeLocationFails: Story = {
  parameters: {
    tauri: {
      commands: {
        'plugin:dialog|open': () => 'D:/NewModels',
        set_models_dir: () => { throw new Error('disk full') },
      },
    },
  },
  play: async ({ canvasElement }) => {
    onReload.mockClear()
    onChanged.mockClear()

    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole('button', { name: 'Change location' }))
    const dialog = await body.findByRole('dialog', { name: 'Change model storage location' })

    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    await expect(await canvas.findByText("Couldn't change the model directory.", { exact: true })).toBeVisible()
    await expect(await canvas.findByText('Error: disk full', { exact: true })).toBeVisible()
    await expect(onReload).not.toHaveBeenCalled()
    await expect(onChanged).not.toHaveBeenCalled()
  },
}
