// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelInfo } from '../localModeShared'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  open: vi.fn(),
  listen: vi.fn(),
  refreshModeStatus: vi.fn(),
  reconnectProvider: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: mocks.open }))
vi.mock('@/services/store', () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}))
vi.mock('@/stores/modeStatus', () => ({ refreshModeStatus: mocks.refreshModeStatus }))
vi.mock('@/services/recorder', () => ({ reconnectProvider: mocks.reconnectProvider }))

import LocalModeSection from '../LocalModeSection'
import { LocalModeAdvancedSection } from '../LocalModeAdvancedSection'

const availableModel: ModelInfo = {
  id: 'model-a',
  name: 'Test ASR',
  description: 'Test model',
  model_type: 'gguf',
  total_size_bytes: 1024,
  languages: ['en'],
  sources: [
    {
      source: 'HuggingFace',
      files: [{ name: 'model.gguf', url: 'https://example.com/model.gguf', size_bytes: 1024, sha256: null }],
    },
  ],
}

const downloadedModel = {
  id: 'model-a',
  name: 'Test ASR',
  model_type: 'gguf',
  total_size_bytes: 1024,
  path: 'C:/models/model.gguf',
  complete: true,
}

const diagnostics = {
  devices: [{ kind: 'cpu', name: 'Test CPU', memory_mb: 0 }],
  current_backend: null,
  loading_model: null,
  native_version: 'test',
  process_memory_mb: 0,
}

let modelsDir = { current: 'C:/OldModels', default_dir: 'C:/DefaultModels', is_custom: true }
let downloadedCalls = 0
let downloadedAfterChange = false
let setModelsDirFails = false

function renderSections() {
  return render(
    <div>
      <LocalModeSection speechLanguage="en" />
      <LocalModeAdvancedSection />
    </div>,
  )
}

beforeEach(() => {
  mocks.invoke.mockReset()
  mocks.getSetting.mockReset()
  mocks.setSetting.mockReset()
  mocks.open.mockReset()
  mocks.listen.mockReset()
  mocks.refreshModeStatus.mockReset()
  mocks.reconnectProvider.mockReset()

  modelsDir = { current: 'C:/OldModels', default_dir: 'C:/DefaultModels', is_custom: true }
  downloadedCalls = 0
  downloadedAfterChange = false
  setModelsDirFails = false

  mocks.open.mockResolvedValue('C:/NewModels')
  mocks.setSetting.mockResolvedValue(undefined)
  mocks.listen.mockResolvedValue(() => {})
  mocks.refreshModeStatus.mockResolvedValue(undefined)
  mocks.getSetting.mockImplementation(async (key: string) => {
    if (key === 'localAsr.modelId') return 'model-a'
    if (key === 'localAsr.downloadSource') return 'HuggingFace'
    if (key === 'localAsr.accelerator') return 'auto'
    if (key === 'localAsr.unloadIdleMinutes') return 0
    return undefined
  })
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case 'list_available_models':
        return [availableModel]
      case 'list_downloaded_models':
        downloadedCalls += 1
        return downloadedAfterChange ? [downloadedModel] : []
      case 'gguf_asr_diagnostics':
        return diagnostics
      case 'get_models_dir':
        return modelsDir
      case 'set_models_dir':
        if (setModelsDirFails) throw new Error('disk full')
        modelsDir = {
          current: args?.dir === null ? modelsDir.default_dir : String(args?.dir),
          default_dir: modelsDir.default_dir,
          is_custom: args?.dir !== null,
        }
        downloadedAfterChange = true
        return undefined
      case 'open_models_folder':
      case 'open_model_folder':
      case 'preload_local_model':
      case 'set_local_model_idle_unload':
        return undefined
      default:
        throw new Error(`Unexpected Tauri command in test: ${command}`)
    }
  })
})

describe('local mode storage directory changes', () => {
  it('refreshes the downloaded model list after the directory changes', async () => {
    const user = userEvent.setup()
    renderSections()
    await screen.findAllByText('Test ASR')

    const toggle = screen.getByRole('button', { name: /Engine & storage/ })
    await user.click(toggle)
    await user.click(await screen.findByRole('button', { name: 'Change location' }))
    await screen.findByText('Change model storage location')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(downloadedCalls).toBe(2))
    await screen.findByLabelText('Downloaded')
  })

  it('does not refresh the downloaded list when the directory change fails', async () => {
    setModelsDirFails = true
    const user = userEvent.setup()
    renderSections()
    await screen.findAllByText('Test ASR')

    const toggle = screen.getByRole('button', { name: /Engine & storage/ })
    await user.click(toggle)
    await user.click(await screen.findByRole('button', { name: 'Change location' }))
    await screen.findByText('Change model storage location')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    await screen.findByText("Couldn't change the model directory.")
    expect(downloadedCalls).toBe(1)
  })
})
