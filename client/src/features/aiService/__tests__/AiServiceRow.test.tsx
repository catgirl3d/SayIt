// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'

const mocks = vi.hoisted(() => ({ getSetting: vi.fn(), setSetting: vi.fn(), loadAiProfiles: vi.fn() }))

vi.mock('@/services/store', () => ({ getSetting: mocks.getSetting, setSetting: mocks.setSetting }))
vi.mock('@/services/settings/aiProfileStore', () => ({ loadAiProfiles: mocks.loadAiProfiles }))

import AiServiceRow from '../AiServiceRow'
import { useAiServiceChoice } from '../useAiServiceChoice'

const active = { id: 'p-active', provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: 'sk-1', model: 'gpt-active' }
const other = { id: 'p-other', provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: 'sk-2', model: 'gpt-other' }
const incomplete = { id: 'p-broken', provider: 'openai', apiUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-broken' }
const MISSING = 'Nothing works without it.'

function Row() {
  const choice = useAiServiceChoice('feature.aiProfileId')
  return choice.loading ? null : <AiServiceRow choice={choice} description="What it does." missingText={MISSING} />
}

function renderRow() {
  render(<MemoryRouter><Row /></MemoryRouter>)
}

const trigger = () => screen.findByRole('button', { name: t('aiChoice.label') })
const followText = (name: string) => t('aiChoice.followNamed', { name })

describe('AiServiceRow', () => {
  beforeEach(() => {
    mocks.getSetting.mockReset().mockResolvedValue('')
    mocks.setSetting.mockReset().mockResolvedValue(undefined)
    mocks.loadAiProfiles.mockReset().mockResolvedValue({ profiles: [active, other], activeId: 'p-active' })
  })

  it('names the active provider while none is chosen', async () => {
    renderRow()

    expect((await trigger()).textContent).toContain(followText('gpt-active'))
    expect(screen.getByText('What it does.')).toBeTruthy()
    expect(screen.queryByText(MISSING)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('saves another provider and goes back to the active one', async () => {
    renderRow()
    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('button', { name: /^gpt-other/ }))

    await waitFor(() => expect(mocks.setSetting).toHaveBeenLastCalledWith('feature.aiProfileId', 'p-other'))
    await waitFor(async () => expect((await trigger()).textContent).toContain('gpt-other'))

    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('button', { name: new RegExp(t('aiChoice.follow')) }))
    await waitFor(() => expect(mocks.setSetting).toHaveBeenLastCalledWith('feature.aiProfileId', ''))
  })

  it('names the new active provider after it changes on the AI providers page', async () => {
    renderRow()
    await trigger()

    mocks.loadAiProfiles.mockResolvedValue({ profiles: [active, other], activeId: 'p-other' })
    window.dispatchEvent(new Event('ai-profiles-changed'))

    await waitFor(async () => expect((await trigger()).textContent).toContain(followText('gpt-other')))
  })

  it('offers setup instead of an empty list when there are no providers', async () => {
    mocks.loadAiProfiles.mockResolvedValue({ profiles: [], activeId: '' })
    renderRow()

    expect(await screen.findByText(MISSING)).toBeTruthy()
    expect(screen.getByRole('link', { name: t('aiChoice.setUp') }).getAttribute('href')).toBe('/ai-service')
    expect(screen.queryByRole('button', { name: t('aiChoice.label') })).toBeNull()
  })

  it.each([
    { name: 'the active provider', saved: '', activeId: 'p-broken' },
    { name: 'the chosen provider', saved: 'p-broken', activeId: 'p-active' },
  ])('warns when $name is incomplete and links to setup', async ({ saved, activeId }) => {
    mocks.getSetting.mockResolvedValue(saved)
    mocks.loadAiProfiles.mockResolvedValue({ profiles: [active, incomplete], activeId })
    renderRow()

    expect(await screen.findByText(t('aiChoice.incomplete'))).toBeTruthy()
    expect(screen.getByRole('link', { name: t('aiChoice.setUp') }).getAttribute('href')).toBe('/ai-service')
    expect(await trigger()).toBeTruthy()
  })

  it('says that the active provider is used after the chosen one was removed', async () => {
    mocks.getSetting.mockResolvedValue('p-removed')
    renderRow()

    expect(await screen.findByText(t('aiChoice.removed'))).toBeTruthy()
    expect((await trigger()).textContent).toContain(t('aiChoice.removedOption'))
    expect(screen.queryByText(t('aiChoice.incomplete'))).toBeNull()
  })

  it('keeps the previous choice when saving fails', async () => {
    mocks.setSetting.mockRejectedValue(new Error('disk full'))
    renderRow()
    fireEvent.click(await trigger())
    fireEvent.click(screen.getByRole('button', { name: /^gpt-other/ }))

    expect((await screen.findByRole('alert')).textContent).toContain(t('aiChoice.saveError'))
    expect((await trigger()).textContent).toContain(followText('gpt-active'))
  })

  it('does not claim that no provider is set up when the list cannot be read, and Retry recovers', async () => {
    mocks.loadAiProfiles.mockRejectedValue(new Error('storage unavailable'))
    renderRow()

    expect((await screen.findByRole('alert')).textContent).toContain(t('aiChoice.loadError'))
    expect(screen.queryByText(MISSING)).toBeNull()

    mocks.loadAiProfiles.mockResolvedValue({ profiles: [active], activeId: 'p-active' })
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))

    expect((await trigger()).textContent).toContain(followText('gpt-active'))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
