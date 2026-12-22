// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { t } from '@/i18n'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { providerLabel } from '@/services/settings/aiProviderCatalog'
import AskServiceRow from '../AskServiceRow'

const base: RuntimeAiConfig = {
  provider: 'openai',
  apiUrl: 'https://api.openai.com',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  reasoningEffort: '',
  serviceTier: '',
}

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{location.pathname}</div>
}

function renderRow(config: RuntimeAiConfig) {
  return render(
    <MemoryRouter initialEntries={['/ask-ai']}>
      <AskServiceRow config={config} />
      <LocationProbe />
    </MemoryRouter>,
  )
}

describe('AskServiceRow', () => {
  it('shows the provider and model when complete, and Change opens /ai-service', async () => {
    renderRow(base)

    expect(screen.getByText(t('askAi.serviceLabel'))).toBeTruthy()
    expect(screen.getByText(`${providerLabel('openai')} · gpt-4o-mini`)).toBeTruthy()
    expect(screen.queryByText(t('askAi.serviceMissing'))).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: t('askAi.serviceChange') }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/ai-service'))
  })

  it('shows only the provider name for a keyless provider with a blank model', () => {
    renderRow({
      ...base,
      provider: 'ollama',
      apiUrl: 'http://127.0.0.1:11434',
      apiKey: '',
      model: '',
    })

    expect(screen.getByText(providerLabel('ollama'))).toBeTruthy()
    expect(screen.queryByText(t('askAi.serviceMissing'))).toBeNull()
    expect(screen.getByRole('button', { name: t('askAi.serviceChange') })).toBeTruthy()
  })

  it('warns when the service is incomplete and Set up opens /ai-service', async () => {
    renderRow({ ...base, provider: 'openai_compat', apiUrl: '', apiKey: '', model: '' })

    const warning = screen.getByText(t('askAi.serviceMissing'))
    expect(warning.className).toContain('text-warning-strong')
    expect(screen.queryByRole('button', { name: t('askAi.serviceChange') })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: t('askAi.serviceSetUp') }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/ai-service'))
  })
})
