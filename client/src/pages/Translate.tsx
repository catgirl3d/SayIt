import { useEffect, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import AlphaBadge from '@/components/AlphaBadge'
import { DeleteRecordDialog } from '@/components/history/DeleteRecordDialog'
import { HistoryOffNote } from '@/components/history/HistoryOffNote'
import { RecentRecords } from '@/components/history/RecentRecords'
import { useRecentRecords } from '@/components/history/useRecentRecords'
import { useT } from '@/i18n/useT'
import { getSetting, setSetting, type HistoryRecord } from '@/services/store'
import * as bridge from '@/services/bridge'
import { TRANSLATE_AI_PROFILE_KEY } from '@/services/featureAiConfig'
import {
  loadTranslateLanguages,
  saveTranslateLanguages,
  type TranslateLanguages,
} from '@/services/translate/translateLanguages'
import AiServiceRow from '@/features/aiService/AiServiceRow'
import { useAiServiceChoice } from '@/features/aiService/useAiServiceChoice'
import TranslateShortcutInput from '@/features/translate/TranslateShortcutInput'
import TranslateLanguageRules from '@/features/translate/TranslateLanguageRules'
import TranslationList from '@/features/translate/TranslationList'

interface TranslateSettings {
  shortcut: string
  languages: TranslateLanguages
  historyEnabled: boolean
}

export default function Translate() {
  const t = useT()
  const [settings, setSettings] = useState<TranslateSettings | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [loadVersion, setLoadVersion] = useState(0)
  const [translationToDelete, setTranslationToDelete] = useState<HistoryRecord | null>(null)
  const service = useAiServiceChoice(TRANSLATE_AI_PROFILE_KEY)
  const recent = useRecentRecords('translationsOnly')

  useEffect(() => {
    let disposed = false
    void Promise.all([
      getSetting<string>('shortcutTranslate'),
      loadTranslateLanguages(),
      getSetting<boolean>('historyEnabled'),
    ]).then(
      ([shortcut, languages, historyEnabled]) => {
        if (disposed) return
        setSettings({ shortcut, languages, historyEnabled })
        setLoadFailed(false)
      },
      () => {
        if (!disposed) setLoadFailed(true)
      },
    )
    return () => { disposed = true }
  }, [loadVersion])

  /** Shows the new value only once it is saved. */
  const save = async (write: () => Promise<void>, change: Partial<TranslateSettings>) => {
    try {
      await write()
    } catch {
      setSaveFailed(true)
      return false
    }
    setSettings((current) => current && { ...current, ...change })
    setSaveFailed(false)
    return true
  }

  const handleShortcutChange = async (shortcut: string) => {
    if (await save(() => setSetting('shortcutTranslate', shortcut), { shortcut })) {
      bridge.notifyShortcutsChanged()
    }
  }

  const allSettled = (settings !== null || loadFailed) && !service.loading && recent.settled
  const historyOff = settings?.historyEnabled === false
  const noTranslations = !recent.error && recent.records.length === 0

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header>
        <h1 className="mb-2 flex items-center gap-2 text-2xl font-bold">
          {t('nav.translate')}
          <AlphaBadge className="text-xs" />
        </h1>
        <p className="text-sm text-muted-foreground">{t('translate.description')}</p>
      </header>
      {allSettled && (
        <>
          <Card>
            <CardContent className="divide-y p-0">
              {loadFailed || !settings ? (
                <div className="flex flex-col items-start gap-2 px-6 py-5">
                  <p role="alert" className="text-xs text-destructive">{t('translate.loadFailed')}</p>
                  <Button variant="outline" size="sm" onClick={() => setLoadVersion((version) => version + 1)}>
                    {t('common.retry')}
                  </Button>
                </div>
              ) : (
                <>
                  <div className="grid divide-y lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] lg:divide-x lg:divide-y-0">
                    <div className="flex min-w-0 flex-col justify-center px-6 py-5">
                      <TranslateShortcutInput
                        value={settings.shortcut}
                        onChange={(value) => { void handleShortcutChange(value) }}
                      />
                    </div>
                    <div className="min-w-0 px-6 py-5">
                      <TranslateLanguageRules
                        languages={settings.languages}
                        onChange={(languages) => {
                          void save(() => saveTranslateLanguages(languages), { languages })
                        }}
                      />
                    </div>
                  </div>
                  <div className="px-6 py-5">
                    <AiServiceRow
                      choice={service}
                      description={t('translate.serviceDesc')}
                      missingText={t('translate.serviceMissing')}
                    />
                  </div>
                  {saveFailed && (
                    <p role="alert" className="px-6 py-3 text-xs text-destructive">{t('translate.saveFailed')}</p>
                  )}
                </>
              )}
            </CardContent>
          </Card>
          {historyOff && <HistoryOffNote text={t('translate.historyOff')} />}
          {/* With History off and nothing kept, promising that translations will appear would be false. */}
          {!(historyOff && noTranslations) && (
            <RecentRecords
              title={t('translate.recentTitle')}
              loadFailedText={t('translate.recentLoadFailed')}
              recent={recent}
            >
              {noTranslations ? (
                <Card>
                  <CardContent className="px-6 py-8 text-center text-sm text-muted-foreground">
                    {t('translate.recentEmpty')}
                  </CardContent>
                </Card>
              ) : (
                <TranslationList records={recent.records} onDelete={setTranslationToDelete} />
              )}
            </RecentRecords>
          )}
        </>
      )}
      {translationToDelete && (
        <DeleteRecordDialog
          record={translationToDelete}
          onCancel={() => setTranslationToDelete(null)}
          onDeleted={() => {
            setTranslationToDelete(null)
            recent.reload()
          }}
        />
      )}
    </div>
  )
}
