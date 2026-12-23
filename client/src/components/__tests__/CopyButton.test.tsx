// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { t } from '@/i18n'

const mocks = vi.hoisted(() => ({ copyText: vi.fn() }))
vi.mock('@/services/bridge', () => ({ copyText: mocks.copyText }))

import CopyButton from '../CopyButton'

const button = () => screen.getByRole('button', { name: t('record.copy') })
const showsCheck = () => button().querySelector('.success-check') !== null
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

describe('CopyButton', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.copyText.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('copies the text and shows a check for a moment', async () => {
    render(<CopyButton text="Hello." />)

    fireEvent.click(button())
    await wait(0)
    expect(mocks.copyText).toHaveBeenCalledWith('Hello.')
    expect(showsCheck()).toBe(true)

    await wait(1499)
    expect(showsCheck()).toBe(true)
    await wait(1)
    expect(showsCheck()).toBe(false)
  })

  it('falls back to the browser clipboard when the native copy fails', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    mocks.copyText.mockRejectedValue(new Error('clipboard locked'))
    render(<CopyButton text="Hello." />)

    fireEvent.click(button())
    await wait(0)

    expect(writeText).toHaveBeenCalledWith('Hello.')
    expect(showsCheck()).toBe(true)
  })

  it('keeps the check for the full time after a second copy', async () => {
    render(<CopyButton text="Hello." />)

    fireEvent.click(button())
    await wait(1000)
    fireEvent.click(button())
    await wait(1000)
    expect(showsCheck()).toBe(true)

    await wait(500)
    expect(showsCheck()).toBe(false)
  })
})
