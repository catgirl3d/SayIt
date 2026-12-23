import { fireEvent } from '@testing-library/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { emit, listen } from '@tauri-apps/api/event'
import { expect, waitFor, within } from 'storybook/test'
import { t } from '@/i18n'
import { getTauriJournal } from '@/storybook/tauriMock'
import Overlay from './Overlay'

const meta = {
  title: 'overlay/Overlay',
  component: Overlay,
  parameters: {
    layout: 'fullscreen',
    tauri: {
      commands: {
        overlay_ready: () => undefined,
        overlay_render_ack: () => undefined,
        hide_overlay: () => undefined,
        set_escape_action_mode: () => undefined,
        copy_text: () => undefined,
        append_debug_log: () => undefined,
      },
    },
  },
} satisfies Meta<typeof Overlay>

export default meta
type Story = StoryObj<typeof meta>

const BARS = [12, 16, 9, 14, 18, 8, 11, 15, 10, 13, 17, 7, 12, 16, 9, 14, 18, 8, 11, 15, 10, 13, 17, 7]
const SHOW = { _overlayShowId: 1, _overlayGeneration: 0, _overlayProbe: false, animationsEnabled: true }

function Stage() {
  return (
    <div className="flex h-[220px] w-full items-end justify-center bg-black p-4">
      <Overlay />
    </div>
  )
}

function FrameStage() {
  return (
    <div className="h-[244px] w-[600px] overflow-hidden bg-black">
      <Overlay />
    </div>
  )
}

async function emitState(payload: Record<string, unknown>) {
  await emit('overlay-state', payload)
}

async function waitUntilReady() {
  // overlay_ready is sent after the state listener is registered.
  await waitFor(() => {
    expect(getTauriJournal().calls.some(({ command }) => command === 'overlay_ready')).toBe(true)
  })
}

async function waitUntilListening(animationsEnabled = true) {
  await waitUntilReady()
  await emitState({
    state: 'listening',
    ...SHOW,
    animationsEnabled,
    bars: BARS,
    barCount: BARS.length,
    showDuration: true,
  })
  // Let the listening frame render: the last waveform frame is captured during it.
  await waitFor(() => {
    expect(document.querySelector('.overlay-pill-recording-listening')).not.toBeNull()
  })
}

export const RecordingWarning: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emitState({
      state: 'listening',
      ...SHOW,
      bars: BARS,
      barCount: BARS.length,
      warning: 'Speak closer to the microphone',
      warningTone: 'warn',
      elapsedSec: 295,
      showDuration: true,
    })

    await waitFor(() => {
      expect(document.querySelector('.overlay-attention')?.textContent).toBe('Speak closer to the microphone')
    })
    await expect(document.querySelector('.overlay-breathe')).not.toBeNull()
  },
}

export const ProcessingProgress: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emitState({ state: 'thinking', ...SHOW, elapsedSec: 10 })

    await waitFor(() => {
      expect(document.querySelector('.overlay-wave-collapse')).not.toBeNull()
    })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-thinking')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-thinking-ring-progress')).not.toBeNull()
    await expect(document.querySelector('.overlay-thinking-ring')).not.toBeNull()
    await expect(document.querySelector('.sr-only')?.textContent).toBe('Processing')
    await expect(document.querySelector('.overlay-progress-estimate')).toBeNull()
    await expect(document.querySelector('.overlay-progress-sheen')).toBeNull()
    await expect(document.querySelector('.overlay-ai-sparkle')).toBeNull()
  },
}

export const ProcessingAi: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emitState({ state: 'thinking', ...SHOW, thinkingAi: true, elapsedSec: 10 })

    await waitFor(() => {
      expect(document.querySelector('.overlay-ai-sparkle')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-ai-sparkle')?.getAttribute('aria-hidden')).toBe('true')
    await expect(document.querySelector('.sr-only')?.textContent).toBe('AI processing')
  },
}

export const ProcessingAiCleared: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emitState({ state: 'thinking', ...SHOW, thinkingAi: true, elapsedSec: 10 })

    await waitFor(() => {
      expect(document.querySelector('.overlay-ai-sparkle')).not.toBeNull()
    })

    // Omitting the flag on a full thinking update means this run is not AI-processed.
    await emitState({ state: 'thinking', ...SHOW, elapsedSec: 10 })
    await waitFor(() => {
      expect(document.querySelector('.overlay-ai-sparkle')).toBeNull()
      expect(document.querySelector('.sr-only')?.textContent).toBe('Processing')
    })
  },
}

export const AnimationsOff: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening(false)
    await emitState({ state: 'thinking', ...SHOW, animationsEnabled: false, elapsedSec: 10 })

    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-thinking')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-thinking-ring-progress')).not.toBeNull()
    await expect(document.querySelector('.overlay-thinking-ring')).not.toBeNull()
    await expect(document.querySelector('.overlay-wave-collapse')).toBeNull()
    await expect(document.querySelector('.overlay-progress-estimate')).toBeNull()
    await expect(document.querySelector('.overlay-progress-creep')).toBeNull()
    await expect(document.querySelector('.overlay-progress-sheen')).toBeNull()
    await expect(document.querySelector('.overlay-ai-sparkle')).toBeNull()
  },
}

export const ProcessingAiAnimationsOff: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening(false)
    await emitState({ state: 'thinking', ...SHOW, animationsEnabled: false, thinkingAi: true, elapsedSec: 10 })

    await waitFor(() => {
      expect(document.querySelector('.overlay-thinking-ring')).not.toBeNull()
    })
    await waitFor(() => {
      expect(document.querySelector('.overlay-ai-sparkle')).not.toBeNull()
      expect(document.querySelector('.sr-only')?.textContent).toBe('AI processing')
    })
  },
}

export const RecordingStart: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilReady()
    await emitState({ state: 'waiting', ...SHOW })

    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-recording-waiting')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-pill-enter-circle')).not.toBeNull()

    await emitState({ state: 'listening', ...SHOW, bars: BARS, barCount: BARS.length })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-recording-listening')).not.toBeNull()
    })
  },
}

export const ProcessingToNoSpeech: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emitState({ state: 'thinking', ...SHOW, elapsedSec: 10 })
    await waitFor(() => {
      expect(document.querySelector('.overlay-thinking-ring')).not.toBeNull()
    })

    await emitState({ state: 'toast', ...SHOW, toastText: 'No speech detected', toastTone: 'warn' })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-notice-from-circle')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-pill-thinking')).toBeNull()
    await expect(document.querySelector('.overlay-thinking-circle-leave')).not.toBeNull()
    await expect(document.querySelector('.overlay-notice-from-circle')?.textContent).toContain('No speech detected')
  },
}

export const ProcessingToNoSpeechAnimationsOff: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening(false)
    await emitState({ state: 'thinking', ...SHOW, animationsEnabled: false, elapsedSec: 10 })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-thinking')).not.toBeNull()
    })

    await emitState({ state: 'toast', ...SHOW, animationsEnabled: false, toastText: 'No speech detected', toastTone: 'warn' })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-notice-from-circle')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-thinking-circle')).toBeNull()
    await expect(document.querySelector('.overlay-preparing-ghost')).toBeNull()
    await expect(document.querySelector('.overlay-notice-content')?.textContent).toContain('No speech detected')
  },
}

export const ProcessingExit: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emitState({ state: 'thinking', ...SHOW, elapsedSec: 10 })
    await waitFor(() => {
      expect(document.querySelector('.overlay-thinking-ring')).not.toBeNull()
    })

    await emitState({ state: 'thinking', ...SHOW, elapsedSec: 10, exit: true })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-exit-thinking')).not.toBeNull()
    })
  },
}

export const StartFailedFromCircle: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilReady()
    await emitState({ state: 'waiting', ...SHOW })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-recording-waiting')).not.toBeNull()
    })

    await emitState({ state: 'error', ...SHOW, errorMessage: 'Recording could not start' })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-notice-from-circle')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-pill-recording-waiting')).toBeNull()
    await expect(document.querySelector('.overlay-pill-exit-notice')).toBeNull()
  },
}

export const RecordingStartAnimationsOff: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilReady()
    await emitState({ state: 'waiting', ...SHOW, animationsEnabled: false })

    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-recording-waiting')).not.toBeNull()
    })
    await expect(document.querySelector('.overlay-pill-enter-circle')).not.toBeNull()

    await emitState({ state: 'listening', ...SHOW, animationsEnabled: false, bars: BARS, barCount: BARS.length })
    await waitFor(() => {
      expect(document.querySelector('.overlay-pill-recording-listening')).not.toBeNull()
    })
  },
}

export const HiddenBetweenShows: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emit('overlay-hidden', { showId: 1 })
    await waitFor(() => {
      expect(document.querySelector('[data-overlay-content]')).toBeNull()
    })

    await emitState({ state: 'waiting', ...SHOW, _overlayShowId: 2 })
    await waitFor(() => {
      expect(document.querySelector('[data-overlay-content]')).not.toBeNull()
    })
  },
}

/** A translation presents processing on a hidden window: no recording comes before it. */
export const ProcessingWithoutRecording: Story = {
  render: () => <Stage />,
  play: async () => {
    await waitUntilListening()
    await emit('overlay-hidden', { showId: 1 })
    await emitState({ state: 'thinking', ...SHOW, _overlayShowId: 2, thinkingAi: true, elapsedSec: 0 })

    await waitFor(() => {
      expect(document.querySelector('.overlay-thinking-circle-from-waiting')).not.toBeNull()
    })
  },
}

async function waitUntilAskListening(micSourceLabel?: string) {
  await waitUntilReady()
  await emitState({
    state: 'waiting',
    ...SHOW,
    askRun: true,
    micSourceMode: micSourceLabel ? 'fixed' : null,
    micSourceLabel: micSourceLabel ?? '',
  })
  await emitState({
    state: 'listening',
    ...SHOW,
    askRun: true,
    bars: BARS,
    barCount: BARS.length,
    showDuration: true,
    micSourceMode: micSourceLabel ? 'fixed' : null,
    micSourceLabel: micSourceLabel ?? '',
  })
  await waitFor(() => {
    expect(document.querySelector('.overlay-pill-recording-listening')).not.toBeNull()
  })
  await waitFor(() => {
    expect(document.querySelector('[data-overlay-ask-chip]')?.textContent).toContain(t('overlay.askLabel'))
  })
}

export const AskRunWithChip: Story = {
  render: () => <FrameStage />,
  play: async () => {
    await waitUntilAskListening()

    const chip = document.querySelector('[data-overlay-ask-chip]')
    expect(chip?.textContent).toContain(t('overlay.askLabel'))
    expect(document.body.textContent).not.toContain('USB Headset')
  },
}

export const AskRunWithChipAndMicHint: Story = {
  render: () => <FrameStage />,
  play: async () => {
    await waitUntilAskListening('USB Headset')

    const chip = document.querySelector('[data-overlay-ask-chip]')
    expect(chip?.textContent).toContain(t('overlay.askLabel'))
    expect(document.body.textContent).toContain('USB Headset')
    expect(chip?.parentElement?.textContent).toContain('USB Headset')
  },
}

const LONG_TRANSCRIPT = [
  'This is a longer dictated text, which stays on the card when it could not be inserted.',
  'The text area scrolls when the transcript does not fit, while the title, the hint and the',
  'buttons stay in place, so the text can always be copied or the card can be closed.',
  'Another sentence makes the transcript long enough to show the scrollable area of the card.',
].join(' ')

export const TranscriptCard: Story = {
  render: () => <FrameStage />,
  play: async () => {
    await waitUntilReady()
    await emitState({
      state: 'fallback',
      ...SHOW,
      cardToken: 43,
      fallbackText: LONG_TRANSCRIPT,
      fallbackReason: 'not_editable',
    })

    await waitFor(() => {
      expect(document.body.textContent).toContain(LONG_TRANSCRIPT)
    })
    expect(document.body.textContent).toContain(t('overlay.fallbackHint'))
  },
}

export const TranscriptCardSelectionTooLong: Story = {
  render: () => <FrameStage />,
  play: async () => {
    await waitUntilReady()
    await emitState({
      state: 'fallback',
      ...SHOW,
      cardToken: 44,
      fallbackText: LONG_TRANSCRIPT,
      fallbackReason: 'selection_too_long',
    })

    await waitFor(() => {
      expect(document.body.textContent).toContain(t('overlay.selectionTooLongHint'))
    })
    expect(document.body.textContent).not.toContain(t('overlay.fallbackHint'))

    fireEvent.click(within(document.body).getByRole('button', { name: t('overlay.copyText') }))
    await waitFor(() => {
      const call = getTauriJournal().calls.find(({ command }) => command === 'copy_text')
      expect((call?.args as { text?: string } | undefined)?.text).toBe(LONG_TRANSCRIPT)
    })
  },
}

export const AnswerCardEndToEnd: Story = {
  render: () => <FrameStage />,
  play: async () => {
    await waitUntilReady()
    let resolveDismissed: (token: number) => void
    const dismissed = new Promise<number>((resolve) => { resolveDismissed = resolve })
    const unlisten = await listen<{ token: number }>('overlay-card-dismissed', (event) => {
      resolveDismissed(event.payload.token)
    })
    try {
      await emitState({
        state: 'answer',
        ...SHOW,
        cardToken: 42,
        answerPhase: 'ready',
        answerQuestion: 'What is the capital of France?',
        answerText: 'Paris is the capital of France.',
      })

      await waitFor(() => {
        expect(document.body.textContent).toContain('Paris is the capital of France.')
      })
      const content = document.querySelector('[data-overlay-content]')
      expect(content?.classList.contains('pointer-events-auto')).toBe(true)
      const closeButton = Array.from(document.querySelectorAll('button')).find(
        (button) => button.getAttribute('aria-label') === t('overlay.dismissAnswer'),
      )
      if (!closeButton) throw new Error('answer close button is missing')
      fireEvent.click(closeButton)

      expect(await dismissed).toBe(42)
    } finally {
      unlisten()
    }
  },
}
