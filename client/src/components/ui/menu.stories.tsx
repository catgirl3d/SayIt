import { useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Download, Ellipsis, Loader2, Pencil, RotateCcw, Trash2 } from 'lucide-react'
import { expect, fn, userEvent, within } from 'storybook/test'
import { MenuButton, type MenuItem } from './menu'

const onEdit = fn()

const items: MenuItem[] = [
  { key: 'edit', label: 'Edit', icon: Pencil, onSelect: onEdit },
  { key: 'reprocess', label: 'Transcribe again', icon: RotateCcw, disabled: true, onSelect: () => undefined },
  { key: 'download', label: 'Download audio', icon: Download, onSelect: () => undefined },
  { key: 'delete', label: 'Delete', icon: Trash2, destructive: true, onSelect: () => undefined },
]

function StatefulMenu({ initiallyOpen = false, busy = false }: { initiallyOpen?: boolean; busy?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen)
  return (
    <MenuButton label="More actions" items={items} open={open} onOpenChange={setOpen}>
      {busy
        ? <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
        : <Ellipsis className="h-3.5 w-3.5 text-muted-foreground" />}
    </MenuButton>
  )
}

const meta = {
  title: 'ui/menu',
  component: MenuButton,
  args: {
    label: 'More actions',
    items,
    open: false,
    onOpenChange: () => undefined,
    children: null,
  },
  parameters: {
    layout: 'centered',
  },
} satisfies Meta<typeof MenuButton>

export default meta
type Story = StoryObj<typeof meta>

export const Closed: Story = {
  render: () => <StatefulMenu />,
}

export const Busy: Story = {
  render: () => <StatefulMenu busy />,
}

export const Open: Story = {
  render: () => <StatefulMenu initiallyOpen />,
}

export const ChooseWithKeyboard: Story = {
  render: () => <StatefulMenu />,
  play: async ({ canvasElement }) => {
    onEdit.mockClear()
    const trigger = within(canvasElement).getByRole('button', { name: 'More actions' })
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(trigger)
    await userEvent.keyboard('{ArrowDown}')
    await expect(body.getByRole('menuitem', { name: 'Download audio' })).toHaveFocus()
    await userEvent.keyboard('{Home}{Enter}')

    await expect(onEdit).toHaveBeenCalledTimes(1)
    await expect(body.queryByRole('menu')).toBeNull()
    await expect(trigger).toHaveFocus()
  },
}
