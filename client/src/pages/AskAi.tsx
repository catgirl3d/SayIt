import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { History, Info, Keyboard, MessageCircleQuestion, Mic } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import AlphaBadge from '@/components/AlphaBadge'
import { useT } from '@/i18n/useT'
import { deleteHistoryWithRecording, getSetting, setSetting, type HistoryRecord } from '@/services/store'
import { loadRuntimeAiConfig, type RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import * as bridge from '@/services/bridge'
import AskShortcutInput from '@/features/askAi/AskShortcutInput'
import AskServiceRow from '@/features/askAi/AskServiceRow'
import AskAnswerList from '@/features/askAi/AskAnswerList'
import { useAskAnswers } from '@/features/askAi/useAskAnswers'

export default function AskAi() {
  const t = useT()
  const [shortcut, setShortcut] = useState('')
  const [config, setConfig] = useState<RuntimeAiConfig | null>(null)
  const [historyEnabled, setHistoryEnabled] = useState<boolean | null>(null)
  const [settingsSettled, setSettingsSettled] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [deleteFailed, setDeleteFailed] = useState(false)
  const [loadVersion, setLoadVersion] = useState(0)
  const answers = useAskAnswers()

  useEffect(() => {
    let disposed = false
    void Promise.all([
      getSetting<string>('shortcutAsk'),
      loadRuntimeAiConfig(),
      getSetting<boolean>('historyEnabled'),
    ]).then(
      ([savedShortcut, loadedConfig, savedHistoryEnabled]) => {
        if (disposed) return
        setShortcut(savedShortcut)
        setConfig(loadedConfig)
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

  const handleDeleteAnswer = async (record: HistoryRecord) => {
    try {
      await deleteHistoryWithRecording(record)
    } catch {
      setDeleteFailed(true)
      return
    }
    setDeleteFailed(false)
    answers.reload()
  }

  const steps = [
    { icon: Keyboard, title: t('askAi.stepHold'), description: t('askAi.stepHoldDesc') },
    { icon: Mic, title: t('askAi.stepAsk'), description: t('askAi.stepAskDesc') },
    { icon: MessageCircleQuestion, title: t('askAi.stepRead'), description: t('askAi.stepReadDesc') },
  ]
  const bothSettled = settingsSettled && answers.settled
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
      {bothSettled && (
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
              ) : config && (
                <>
                  <div className="space-y-2 px-6 py-5">
                    <AskShortcutInput
                      value={shortcut}
                      onChange={(value) => { void handleShortcutChange(value) }}
                    />
                    {saveFailed && <p role="alert" className="text-xs text-destructive">{t('askAi.saveFailed')}</p>}
                  </div>
                  <div className="px-6 py-5">
                    <AskServiceRow config={config} />
                  </div>
                </>
              )}
              <p className="flex items-center gap-2 px-6 py-3 text-xs text-muted-foreground">
                <Info className="h-3.5 w-3.5 shrink-0" aria-hidden />
                {t('askAi.knowledgeNote')}
              </p>
            </CardContent>
          </Card>
          {historyEnabled === false && (
            <div className="flex items-start gap-2 rounded-xl border bg-muted/40 px-6 py-3 text-xs leading-relaxed text-muted-foreground">
              <History className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              <p>
                {t('askAi.historyOff')}{' '}
                <Link to="/general" className="underline underline-offset-2 hover:text-foreground">
                  {t('askAi.historyEnable')}
                </Link>
              </p>
            </div>
          )}
          {!showSteps && (
            <section className="space-y-3">
              {answers.error ? (
                <div className="flex flex-col items-start gap-2">
                  <p role="alert" className="text-xs text-destructive">{t('askAi.answersLoadFailed')}</p>
                  <Button variant="outline" size="sm" onClick={answers.reload}>
                    {t('common.retry')}
                  </Button>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-4">
                    <h2 className="text-lg font-semibold">{t('askAi.answersTitle')}</h2>
                    <Link to="/history" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
                      {t('askAi.allHistory')}
                    </Link>
                  </div>
                  {deleteFailed && <p role="alert" className="text-xs text-destructive">{t('askAi.deleteFailed')}</p>}
                  <AskAnswerList records={answers.records} onDelete={(record) => { void handleDeleteAnswer(record) }} />
                  {answers.hasMore && (
                    <div className="flex justify-center">
                      <Button variant="outline" size="sm" onClick={answers.loadMore}>
                        {t('history.loadMore')}
                      </Button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
