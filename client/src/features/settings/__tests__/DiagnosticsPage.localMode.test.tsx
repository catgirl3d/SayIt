// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '@/services/debugLog'

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  getWorkMode: vi.fn(),
  invoke: vi.fn(),
  getRuntimeEvents: vi.fn((): RuntimeEvent[] => []),
}))

vi.mock('@/services/transcription', () => ({
  getWorkMode: (...args: unknown[]) => mocks.getWorkMode(...args),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}))
vi.mock('@/services/store', () => ({
  getSetting: (...args: unknown[]) => mocks.getSetting(...args),
}))
vi.mock('@/services/debugLog', () => ({
  getRuntimeEvents: () => mocks.getRuntimeEvents(),
}))
vi.mock('@/features/settings/DiagnosticsReportPanel', () => ({ default: () => null }))

import DiagnosticsPage from '../DiagnosticsPage'

interface GgufDeviceFixture {
  kind: string
  name: string
  memory_mb: number
}

interface GgufDiagnosticsFixture {
  devices: GgufDeviceFixture[]
  current_backend: string | null
  loading_model: string | null
  native_version: string
  process_memory_mb: number
}

const DIAGNOSTICS: GgufDiagnosticsFixture = {
  devices: [
    { kind: 'cuda', name: 'RTX 4090', memory_mb: 24576 },
    { kind: 'cpu', name: 'Ryzen 9', memory_mb: 0 },
  ],
  current_backend: 'vulkan',
  loading_model: null,
  native_version: '0.9.1',
  process_memory_mb: 512,
}

function mockLocalSettings() {
  mocks.getSetting.mockImplementation(async (key: string) => {
    if (key === 'localAsr.modelId') return 'ggml-model.bin'
    if (key === 'aiEnabled') return false
    return undefined
  })
}

function mockLocalInvoke(diagnostics: GgufDiagnosticsFixture | string) {
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'gguf_asr_diagnostics') {
      if (typeof diagnostics === 'string') throw diagnostics
      return diagnostics
    }
    if (command === 'read_log_file') return null
    throw new Error(`Unexpected Tauri command in test: ${command}`)
  })
}

async function renderLocalDiagnostics(diagnostics: GgufDiagnosticsFixture | string) {
  mockLocalSettings()
  mockLocalInvoke(diagnostics)
  render(<DiagnosticsPage />)
  await screen.findByText('Local engine')
}

function healthRow(label: string): HTMLElement {
  const row = screen.getByText(label).parentElement
  if (!row) throw new Error(`No health row for "${label}"`)
  return row
}

function expectStatus(row: HTMLElement, status: 'ok' | 'error') {
  expect(row.querySelector(status === 'ok' ? '.text-green-500' : '.text-red-500')).not.toBeNull()
}

beforeEach(() => {
  mocks.getSetting.mockReset()
  mocks.getWorkMode.mockReset().mockReturnValue('local')
  mocks.invoke.mockReset()
  mocks.getRuntimeEvents.mockReset().mockReturnValue([])
})

describe('DiagnosticsPage local mode', () => {
  it('shows the runtime event time as a zero-padded local clock', async () => {
    const time = new Date(2026, 0, 2, 3, 4, 5).getTime()
    mocks.getRuntimeEvents.mockReturnValue([
      { time, level: 'error', source: 'recorder', message: 'Recording failed' },
    ])

    await renderLocalDiagnostics(DIAGNOSTICS)

    expect(await screen.findByText('03:04:05')).toBeTruthy()
    expect(screen.getByText('Recording failed')).toBeTruthy()
  })

  it('reports a failed gguf_asr_diagnostics call as a local engine error', async () => {
    const failure = 'gguf diagnostics failed'
    await renderLocalDiagnostics(failure)

    const engine = healthRow('Local engine')
    expect(within(engine).getByText(failure)).toBeTruthy()
    expectStatus(engine, 'error')
    expect(screen.queryByText('Compute device')).toBeNull()
  })

  it('shows the engine backend, process memory and native version on success', async () => {
    await renderLocalDiagnostics(DIAGNOSTICS)

    const engine = healthRow('Local engine')
    expect(within(engine).getByText('vulkan · Process memory 512 MB · transcribe.cpp 0.9.1')).toBeTruthy()
    expectStatus(engine, 'ok')

    const compute = healthRow('Compute device')
    expect(within(compute).getByText('RTX 4090 (cuda, 24 GB), Ryzen 9 (cpu)')).toBeTruthy()
    expectStatus(compute, 'ok')
  })

  it('reports the model currently loading while no backend is active', async () => {
    await renderLocalDiagnostics({
      ...DIAGNOSTICS,
      current_backend: null,
      loading_model: 'qwen3-asr-0.6b.gguf',
    })

    const engine = healthRow('Local engine')
    expect(within(engine).getByText('Loading qwen3-asr-0.6b.gguf… · Process memory 512 MB · transcribe.cpp 0.9.1')).toBeTruthy()
    expectStatus(engine, 'ok')
  })

  it('reports the unloaded model state when neither backend nor loading model is set', async () => {
    await renderLocalDiagnostics({
      ...DIAGNOSTICS,
      current_backend: null,
      loading_model: null,
    })

    const engine = healthRow('Local engine')
    expect(within(engine).getByText('No model loaded (unloaded while idle or not used yet) · Process memory 512 MB · transcribe.cpp 0.9.1')).toBeTruthy()
    expectStatus(engine, 'ok')
  })

  it('reports compute as ok when exactly one device is registered', async () => {
    await renderLocalDiagnostics({
      ...DIAGNOSTICS,
      devices: [DIAGNOSTICS.devices[0]],
    })

    const compute = healthRow('Compute device')
    expect(within(compute).getByText('RTX 4090 (cuda, 24 GB)')).toBeTruthy()
    expectStatus(compute, 'ok')
  })

  it('reports compute as an error when no devices are registered', async () => {
    await renderLocalDiagnostics({ ...DIAGNOSTICS, devices: [] })

    expectStatus(healthRow('Local engine'), 'ok')

    const compute = healthRow('Compute device')
    expect(within(compute).getByText('No compute backend registered')).toBeTruthy()
    expectStatus(compute, 'error')
  })
})
