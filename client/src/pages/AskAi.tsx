import { useEffect, useState } from 'react'
import { Info, Keyboard, MessageCircleQuestion, Mic } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import AlphaBadge from '@/components/AlphaBadge'
import { DeleteRecordDialog } from '@/components/history/DeleteRecordDialog'
import { HistoryOffNote } from '@/components/history/HistoryOffNote'
import { RecentRecords } from '@/components/history/RecentRecords'
import { useRecentRecords } from '@/components/history/useRecentRecords'
import { useT } from '@/i18n/useT'
import { getSetting, setSetting, type HistoryRecord } from '@/services/store'
import { ASK_AI_PROFILE_KEY } from '@/services/featureAiConfig'
import * as bridge from '@/services/bridge'
import AiServiceRow from '@/features/aiService/AiServiceRow'
import { useAiServiceChoice } from '@/features/aiService/useAiServiceChoice'
import AskShortcutInput from '@/features/askAi/AskShortcutInput'
import AskAnswerList from '@/features/askAi/AskAnswerList'

export default function AskAi() {
  const t = useT()
  const [shortcut, setShortcut] = useState('')
  const [historyEnabled, setHistoryEnabled] = useState<boolean | null>(null)
  const [settingsSettled, setSettingsSettled] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [answerToDelete, setAnswerToDelete] = useState<HistoryRecord | null>(null)
  const [loadVersion, setLoadVersion] = useState(0)
  const service = useAiServiceChoice(ASK_AI_PROFILE_KEY)
  const answers = useRecentRecords('answeredOnly')

  useEffect(() => {
    let disposed = false
    void Promise.all([
      getSetting<string>('shortcutAsk'),
      getSetting<boolean>('historyEnabled'),
    ]).then(
      ([savedShortcut, savedHistoryEnabled]) => {
        if (disposed) return
        setShortcut(savedShortcut)
        setHistoryEnabled(savedHistoryEnabled)
        setLoadFailed(false)
        setSettingsSettled(true)
      },
      () => {
        if (disposed) return
        setLoadFailed(true)
        setSettingsSettled(true)
      },
    )
    return () => { disposed = true }
  }, [loadVersion])

  const handleShortcutChange = async (next: string) => {
    try {
      await setSetting('shortcutAsk', next)
    } catch {
      setSaveFailed(true)
      return
    }
    setShortcut(next)
    setSaveFailed(false)
    bridge.notifyShortcutsChanged()
  }

  const steps = [
    { icon: Keyboard, title: t('askAi.stepHold'), description: t('askAi.stepHoldDesc') },
    { icon: Mic, title: t('askAi.stepAsk'), description: t('askAi.stepAskDesc') },
    { icon: MessageCircleQuestion, title: t('askAi.stepRead'), description: t('askAi.stepReadDesc') },
  ]
  const allSettled = settingsSettled && !service.loading && answers.settled
  const showSteps = !answers.error && answers.records.length === 0

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header>
        <h1 className="mb-2 flex items-center gap-2 text-2xl font-bold">
          {t('nav.askAi')}
          <AlphaBadge className="text-xs" />
        </h1>
        <p className="text-sm text-muted-foreground">{t('askAi.description')}</p>
      </header>
      {allSettled && (
        <>
          {showSteps && (
            <Card>
              <CardContent className="grid divide-y p-0 lg:grid-cols-3 lg:divide-x lg:divide-y-0">
                {steps.map(({ icon: Icon, title, description }) => (
                  <div key={title} className="flex min-w-0 items-center gap-3 px-6 py-4">
                    <div className="shrink-0 rounded-lg bg-primary/10 p-2.5 text-primary">
                      <Icon className="h-4 w-4" aria-hidden />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{title}</p>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
          <Card>
            <CardContent className="divide-y p-0">
              {loadFailed ? (
                <div className="flex flex-col items-start gap-2 px-6 py-5">
                  <p role="alert" className="text-xs text-destructive">{t('askAi.loadFailed')}</p>
                  <Button variant="outline" size="sm" onClick={() => setLoadVersion((version) => version + 1)}>
                    {t('common.retry')}
                  </Button>
                </div>
              ) : (
                <>
                  <div className="grid divide-y lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] lg:divide-x lg:divide-y-0">
                    <div className="min-w-0 space-y-2 px-6 py-5">
                      <AskShortcutInput
                        value={shortcut}
                        onChange={(value) => { void handleShortcutChange(value) }}
                      />
                      {saveFailed && <p role="alert" className="text-xs text-destructive">{t('askAi.saveFailed')}</p>}
                    </div>
                    <div className="flex min-w-0 gap-3 px-6 py-5">
                      <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      <div className="min-w-0 space-y-1">
                        <p className="text-sm font-medium">{t('askAi.knowledgeTitle')}</p>
                        <p className="text-xs leading-relaxed text-muted-foreground">{t('askAi.knowledgeNote')}</p>
                      </div>
                    </div>
                  </div>
                  <AiServiceRow choice={service} missingText={t('askAi.serviceMissing')} />
                </>
              )}
            </CardContent>
          </Card>
          {historyEnabled === false && <HistoryOffNote text={t('askAi.historyOff')} />}
          {!showSteps && (
            <RecentRecords title={t('askAi.answersTitle')} loadFailedText={t('askAi.answersLoadFailed')} recent={answers}>
              <AskAnswerList records={answers.records} onDelete={setAnswerToDelete} />
            </RecentRecords>
          )}
        </>
      )}
      {answerToDelete && (
        <DeleteRecordDialog
          record={answerToDelete}
          onCancel={() => setAnswerToDelete(null)}
          onDeleted={() => {
            setAnswerToDelete(null)
            answers.reload()
          }}
        />
      )}
    </div>
  )
}
