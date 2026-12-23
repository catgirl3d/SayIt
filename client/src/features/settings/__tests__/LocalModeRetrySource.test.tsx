// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'
import type { DownloadProgress, ModelInfo } from '../localModeShared'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  listen: vi.fn(),
  refreshModeStatus: vi.fn(),
  reconnectProvider: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }))
vi.mock('@/services/store', () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}))
vi.mock('@/stores/modeStatus', () => ({ refreshModeStatus: mocks.refreshModeStatus }))
vi.mock('@/services/recorder', () => ({ reconnectProvider: mocks.reconnectProvider }))

import LocalModeSection from '../LocalModeSection'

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
    {
      source: 'HuggingFace Mirror',
      files: [{ name: 'model.gguf', url: 'https://mirror.example.com/model.gguf', size_bytes: 1024, sha256: null }],
    },
  ],
}

const diagnostics = {
  devices: [{ kind: 'cpu', name: 'Test CPU', memory_mb: 0 }],
  current_backend: null,
  loading_model: null,
  native_version: 'test',
  process_memory_mb: 0,
}

type ProgressHandler = (event: { payload: DownloadProgress }) => void

let progressHandler: ProgressHandler | undefined

beforeEach(() => {
  mocks.invoke.mockReset()
  mocks.getSetting.mockReset()
  mocks.setSetting.mockReset()
  mocks.listen.mockReset()
  mocks.refreshModeStatus.mockReset()
  mocks.reconnectProvider.mockReset()
  progressHandler = undefined

  mocks.listen.mockImplementation(async (_event: string, handler: ProgressHandler) => {
    progressHandler = handler
    return () => {}
  })
  mocks.getSetting.mockImplementation(async (key: string) => {
    if (key === 'localAsr.modelId') return 'model-a'
    if (key === 'localAsr.downloadSource') return 'HuggingFace'
    if (key === 'localAsr.accelerator') return 'auto'
    return undefined
  })
  mocks.setSetting.mockResolvedValue(undefined)
  mocks.refreshModeStatus.mockResolvedValue(undefined)
  mocks.invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case 'list_available_models':
        return [availableModel]
      case 'list_downloaded_models':
        return []
      case 'gguf_asr_diagnostics':
        return diagnostics
      case 'download_model':
      case 'preload_local_model':
      case 'open_models_folder':
      case 'open_model_folder':
      case 'copy_text':
        return undefined
      default:
        throw new Error(`Unexpected Tauri command in test: ${command}`)
    }
  })
})

describe('local mode download source retry', () => {
  it('retries the failed download with the switched source', async () => {
    const user = userEvent.setup()
    render(<LocalModeSection speechLanguage="en" />)
    await screen.findAllByText('Test ASR')
    await waitFor(() => expect(progressHandler).toBeDefined())

    act(() => {
      progressHandler!({
        payload: {
          model_id: 'model-a',
          file_name: 'model.gguf',
          downloaded_bytes: 10,
          total_bytes: 100,
          percent: 10,
          file_index: 0,
          file_count: 1,
          status: 'failed',
          error: 'network failure',
        },
      })
    })

    const retry = await screen.findByRole('button', { name: /Retry using HF Mirror/ })
    await user.click(retry)

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith('download_model', {
        modelId: 'model-a',
        source: 'HuggingFace Mirror',
      })
    })
  })
})

describe('offline download guide', () => {
  it('copies the link of a model file and says so on its button', async () => {
    const user = userEvent.setup()
    render(<LocalModeSection speechLanguage="en" />)
    await user.click(await screen.findByRole('button', { name: t('local.slowDownloadHint') }))

    await user.click(screen.getByRole('button', { name: t('common.copyLinkAria', { label: 'model.gguf' }) }))

    expect(await screen.findByRole('button', { name: t('common.copiedLink', { label: 'model.gguf' }) })).toBeTruthy()
    expect(mocks.invoke).toHaveBeenCalledWith('copy_text', { text: 'https://example.com/model.gguf' })
  })
})
