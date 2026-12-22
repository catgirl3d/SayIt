import { useEffect, useState } from 'react'
import { Keyboard, MessageCircleQuestion, Mic } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import AlphaBadge from '@/components/AlphaBadge'
import { useT } from '@/i18n/useT'
import { getSetting, setSetting } from '@/services/store'
import { loadRuntimeAiConfig, type RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import * as bridge from '@/services/bridge'
import AskShortcutInput from '@/features/askAi/AskShortcutInput'
import AskServiceRow from '@/features/askAi/AskServiceRow'

export default function AskAi() {
  const t = useT()
  const [shortcut, setShortcut] = useState('')
  const [config, setConfig] = useState<RuntimeAiConfig | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [loadVersion, setLoadVersion] = useState(0)

  useEffect(() => {
    let disposed = false
    setLoadFailed(false)
    void Promise.all([
      getSetting<string>('shortcutAsk'),
      loadRuntimeAiConfig(),
    ]).then(
      ([savedShortcut, loadedConfig]) => {
        if (disposed) return
        setShortcut(savedShortcut)
        setConfig(loadedConfig)
      },
      () => {
        if (!disposed) setLoadFailed(true)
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

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header>
        <h1 className="mb-2 flex items-center gap-2 text-2xl font-bold">
          {t('nav.askAi')}
          <AlphaBadge className="text-xs" />
        </h1>
        <p className="text-sm text-muted-foreground">{t('askAi.description')}</p>
      </header>
      <Card>
        <CardContent className="space-y-6 p-6">
          <div className="grid gap-4 lg:grid-cols-3">
            {steps.map(({ icon: Icon, title, description }) => (
              <div key={title} className="min-w-0">
                <div className="mb-2 inline-flex rounded-lg bg-secondary p-2">
                  <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
                </div>
                <p className="text-sm font-medium">{title}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
              </div>
            ))}
          </div>
          {loadFailed ? (
            <div className="flex flex-col items-start gap-2">
              <p role="alert" className="text-xs text-destructive">{t('askAi.loadFailed')}</p>
              <Button variant="outline" size="sm" onClick={() => setLoadVersion((version) => version + 1)}>
                {t('common.retry')}
              </Button>
            </div>
          ) : config ? (
            <div className="space-y-5">
              <AskShortcutInput
                value={shortcut}
                onChange={(value) => { void handleShortcutChange(value) }}
              />
              {saveFailed && <p role="alert" className="text-xs text-destructive">{t('askAi.saveFailed')}</p>}
              <AskServiceRow config={config} />
            </div>
          ) : null}
        </CardContent>
      </Card>
      <p className="text-xs text-muted-foreground">{t('askAi.knowledgeNote')}</p>
    </div>
  )
}
