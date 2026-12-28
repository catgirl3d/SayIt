import * as bridge from '@/services/bridge'
import { refreshPTTSetting } from '@/services/webviewKeyboardFallback'
import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { Info } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Tooltip } from '@/components/ui/tooltip'
import {
  PTTShortcutInput,
  ComboShortcutInput,
} from './ShortcutInputs'
import { pttShortcutConflictsWithAccelerator, sameAccelerator } from '@/lib/shortcutKeys'
import { getPresetShortcuts, getPromptPresets, getSetting, setSetting, type PromptPreset } from '@/services/store'
import { getDefault } from '@/services/defaults'
import { refreshRecorderSettings } from '@/services/recorder'
import { promptPresetDisplayName } from '@/i18n/displayNames'
import { useT } from '@/i18n/useT'
import PresetShortcutControl from './PresetShortcutControl'
import { usePresetShortcuts } from './usePresetShortcuts'

function ShortcutLabel({ label, help }: { label: string; help: string }) {
  const t = useT()
  return (
    <span className="inline-flex items-center gap-1.5">
      <span>{label}</span>
      <Tooltip variant="light" content={help}>
        <Info
          aria-label={t('settings.helpAria', { label })}
          className="h-3.5 w-3.5 shrink-0 cursor-help text-muted-foreground/50 transition-colors hover:text-muted-foreground"
        />
      </Tooltip>
    </span>
  )
}

export default function ShortcutsSettingsPage() {
  const t = useT()
  const [pttKey, setPttKey] = useState(() => getDefault<string>('shortcutPTT', ''))
  const [handsFreeKey, setHandsFreeKey] = useState('AltRight')
  const [aiToggleKey, setAiToggleKey] = useState('')
  const [askKey, setAskKey] = useState('')
  const [translateKey, setTranslateKey] = useState('')
  const [presets, setPresets] = useState<PromptPreset[]>([])
  const { presetShortcuts, setPresetShortcut } = usePresetShortcuts()

  useEffect(() => {
    getSetting<string>('shortcutPTT').then((value) => setPttKey(value)).catch(() => { })
    getSetting<string>('shortcutHandsFree').then((value) => setHandsFreeKey(value)).catch(() => { })
    getSetting<string>('shortcutToggleAi').then((value) => setAiToggleKey(value)).catch(() => { })
    getSetting<string>('shortcutAsk').then((value) => setAskKey(value)).catch(() => { })
    getSetting<string>('shortcutTranslate').then((value) => setTranslateKey(value)).catch(() => { })
    getPromptPresets().then(setPresets).catch((error) => {
      console.error('[ShortcutsSettingsPage] Failed to load preset list:', error)
    })
  }, [])

  const handlePTTChange = async (key: string) => {
    setPttKey(key)
    await setSetting('shortcutPTT', key)
    await refreshPTTSetting()
    await refreshRecorderSettings()
    bridge.notifyShortcutsChanged()
  }

  const handleHandsFreeChange = async (key: string) => {
    setHandsFreeKey(key)
    await setSetting('shortcutHandsFree', key)
    await refreshPTTSetting()
    await refreshRecorderSettings()
    bridge.notifyShortcutsChanged()
  }

  const validatePTT = useCallback(async (value: string) => {
    if (!value) return null
    if (pttShortcutConflictsWithAccelerator(value, handsFreeKey)) {
      return t('settings.shortcuts.conflictHandsFree')
    }
    if (pttShortcutConflictsWithAccelerator(value, aiToggleKey)) {
      return t('settings.shortcuts.conflictAiToggle')
    }
    if (pttShortcutConflictsWithAccelerator(value, askKey)) {
      return t('settings.shortcuts.conflictAsk')
    }
    if (pttShortcutConflictsWithAccelerator(value, translateKey)) {
      return t('settings.shortcuts.conflictTranslate')
    }
    const presetShortcuts = await getPresetShortcuts()
    if (Object.values(presetShortcuts).some(
      (shortcut) => pttShortcutConflictsWithAccelerator(value, shortcut),
    )) return t('settings.shortcuts.conflictPreset')
    return null
  }, [handsFreeKey, aiToggleKey, askKey, translateKey, t])

  const validateHandsFree = useCallback(async (value: string) => {
    if (!value) return null
    if (pttShortcutConflictsWithAccelerator(pttKey, value)) {
      return t('settings.shortcuts.conflictPtt')
    }
    if (value === aiToggleKey) return t('settings.shortcuts.conflictAiToggle')
    if (sameAccelerator(value, askKey)) return t('settings.shortcuts.conflictAsk')
    if (sameAccelerator(value, translateKey)) return t('settings.shortcuts.conflictTranslate')
    const presetShortcuts = await getPresetShortcuts()
    if (Object.values(presetShortcuts).includes(value)) return t('settings.shortcuts.conflictPreset')
    return null
  }, [pttKey, aiToggleKey, askKey, translateKey, t])

  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="mb-6 text-2xl font-bold">{t('nav.shortcuts')}</h1>
      <div className="space-y-6">
        <Card>
          <CardContent className="p-6">
            <h2 className="text-lg font-semibold">{t('settings.shortcuts.title')}</h2>
            <p className="mb-4 mt-1 text-xs text-muted-foreground">
              {t('settings.shortcuts.escHint')}
            </p>
            <div className="space-y-4">
              <ComboShortcutInput
                value={handsFreeKey}
                onChange={handleHandsFreeChange}
                validate={validateHandsFree}
                label={<ShortcutLabel label={t('settings.shortcuts.handsFree')} help={t('settings.shortcuts.handsFreeHelp')} />}
                description={t('settings.shortcuts.handsFreeDesc')}
              />
              <PTTShortcutInput
                value={pttKey}
                onChange={handlePTTChange}
                validate={validatePTT}
                label={<ShortcutLabel label={t('settings.shortcuts.ptt')} help={t('settings.shortcuts.pttHelp')} />}
                description={t('settings.shortcuts.pttDesc')}
              />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-6">
            <h2 className="text-lg font-semibold">{t('promptPreset.title')}</h2>
            <p className="mb-4 mt-1 text-xs text-muted-foreground">
              {t('settings.shortcuts.presetsDesc')}
            </p>
            <div className="space-y-3">
              {presets.map((preset) => (
                <div key={preset.id} className="flex items-center justify-between gap-4">
                  <span className="text-sm font-medium">{promptPresetDisplayName(preset)}</span>
                  <PresetShortcutControl
                    presetName={promptPresetDisplayName(preset)}
                    value={presetShortcuts[preset.id] || ''}
                    onChange={(accelerator) => {
                      void setPresetShortcut(preset.id, accelerator)
                    }}
                  />
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
        <p className="text-xs text-muted-foreground">
          {t('settings.shortcuts.askMoved')}{' '}
          <span>
            <Link to="/ask-ai" className="underline underline-offset-2 hover:text-foreground">{t('nav.askAi')}</Link>
            {', '}
            <Link to="/translate" className="underline underline-offset-2 hover:text-foreground">{t('nav.translate')}</Link>
            {', '}
            <Link to="/ai-instructions" className="underline underline-offset-2 hover:text-foreground">{t('nav.aiInstructions')}</Link>
          </span>
        </p>
      </div>
    </div>
  )
}
