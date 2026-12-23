import { useEffect, useState } from 'react'
import { AnswerText } from '@/components/AnswerText'
import type { TranslationKey } from '@/i18n'
import { useT } from '@/i18n/useT'
import * as bridge from '@/services/bridge'
import { addRuntimeEvent } from '@/services/debugLog'
import type { AnswerCardKind, AnswerCardPhase } from '@/services/recorder/types'
import { OverlayCardCloseButton, OverlayCardCopyButton } from './OverlayCardButtons'

export interface OverlayAnswerCardProps {
  kind?: AnswerCardKind
  phase: AnswerCardPhase
  question: string
  answer?: string
  errorTitle?: string
  errorDetail?: string
  onDismiss: () => void
}

const CARD_TEXT_KEYS: Record<AnswerCardKind, { title: TranslationKey; dismiss: TranslationKey }> = {
  ask: { title: 'overlay.answerTitle', dismiss: 'overlay.dismissAnswer' },
  selection: { title: 'overlay.selectionResultTitle', dismiss: 'overlay.dismissSelectionResult' },
  translation: { title: 'overlay.translationTitle', dismiss: 'overlay.dismissTranslation' },
}

export default function OverlayAnswerCard({
  kind = 'ask',
  phase,
  question,
  answer = '',
  errorTitle = '',
  errorDetail = '',
  onDismiss,
}: OverlayAnswerCardProps) {
  const t = useT()
  const textKeys = CARD_TEXT_KEYS[kind]
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setCopied(false)
  }, [phase, question, answer])

  const handleCopy = async () => {
    if (phase !== 'ready' || !answer) return
    try {
      await bridge.copyText(answer)
      setCopied(true)
      addRuntimeEvent('info', 'overlay', 'Answer card copied', { kind, textLen: answer.length })
    } catch {
      addRuntimeEvent('warn', 'overlay', 'Answer card copy failed', { kind })
    }
  }

  const cardStyle = {
    background: 'var(--overlay-bg)',
    color: 'var(--overlay-text)',
    borderColor: 'var(--overlay-border)',
  }

  return (
    <div
      data-overlay-content
      className="pointer-events-auto flex max-h-full min-h-0 w-full max-w-[560px] flex-col rounded-xl border p-4"
      style={cardStyle}
    >
      <div className="flex shrink-0 items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold leading-5">
            {t(textKeys.title)}
          </h2>
          <p
            className="mt-0.5 truncate text-xs leading-4"
            style={{ color: 'var(--overlay-text-muted)' }}
            title={question}
          >
            {question}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {phase === 'ready' && answer && (
            <OverlayCardCopyButton copied={copied} onClick={handleCopy} />
          )}
          <OverlayCardCloseButton
            onClick={onDismiss}
            ariaLabel={t(textKeys.dismiss)}
          />
        </div>
      </div>

      {phase === 'pending' && (
        <p className="mt-2 shrink-0 text-sm leading-5" style={{ color: 'var(--overlay-text-dim)' }}>
          {t('overlay.answerThinking')}
        </p>
      )}

      {phase === 'ready' && (
        <div
          className="mt-2 min-h-0 flex-1 overflow-y-auto rounded-lg px-3 py-2 text-sm leading-5 select-text"
          style={{ background: 'var(--overlay-surface)' }}
        >
          <AnswerText text={answer} />
        </div>
      )}

      {phase === 'error' && (
        <div className="mt-2 min-h-0 flex-1 overflow-y-auto pr-1 select-text">
          <p className="text-sm font-medium leading-5">{errorTitle}</p>
          <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-5" style={{ color: 'var(--overlay-text-dim)', overflowWrap: 'anywhere' }}>
            {errorDetail}
          </p>
        </div>
      )}
    </div>
  )
}
