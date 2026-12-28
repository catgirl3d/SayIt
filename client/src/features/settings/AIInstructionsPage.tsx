import { useEffect, useState } from 'react'
import { DEFAULT_BUILTIN_PROMPT_LANGUAGE } from '@/services/defaults'
import { BUILTIN_APP_RULES } from '@/services/personalization/defaults'
import {
  getAppPromptRules,
  saveAppPromptRules,
} from '@/services/personalization/store'
import { moveItem } from '@/components/ui/sortable'
import type { AppPromptRule } from '@/services/personalization/types'
import {
  refreshPreset,
  refreshRecorderSettings,
  setActivePresetCache,
  setPromptPresetsCache,
} from '@/services/recorder'
import { useActivePreset } from '@/hooks/useActivePreset'
import { refreshActivePreset, setActivePresetKnown } from '@/stores/activePreset'
import {
  deletePromptPreset,
  getBuiltinPromptLanguage,
  getPromptPresets,
  moveCustomPromptPreset,
  savePromptPreset,
  setActivePresetId,
  setBuiltinPromptLanguage,
  type BuiltinPromptLanguage,
  type PromptPreset,
} from '@/services/store'
import AIProofreadToggle from './AIProofreadToggle'
import HotwordPromptInjectToggle from './HotwordPromptInjectToggle'
import ContextAwareSection from './ContextAwareSection'
import AppPromptRulesSection from './AppPromptRulesSection'
import PromptPresetSection from './PromptPresetSection'
import { usePresetShortcuts } from './usePresetShortcuts'
import { useTrayHiddenPresets } from './useTrayHiddenPresets'
import { useT } from '@/i18n/useT'

export default function AIInstructionsPage() {
  const t = useT()
  const [presets, setPresets] = useState<PromptPreset[]>([])
  const [promptLanguage, setPromptLanguage] = useState<BuiltinPromptLanguage>(DEFAULT_BUILTIN_PROMPT_LANGUAGE)
  const [promptLanguageChanging, setPromptLanguageChanging] = useState(false)
  const activePreset = useActivePreset()
  const activePresetId = activePreset.id
  const [editingPreset, setEditingPreset] = useState<PromptPreset | null>(null)
  const [appPromptRules, setAppPromptRules] = useState<AppPromptRule[]>([])
  const { presetShortcuts, setPresetShortcut } = usePresetShortcuts()
  const { trayHiddenPresetIds, setPresetHiddenInTray } = useTrayHiddenPresets()

  useEffect(() => {
    void getBuiltinPromptLanguage().then(async (language) => {
      const loadedPresets = await getPromptPresets(language)
      setPromptLanguage(language)
      setPresets(loadedPresets)
    })
    getAppPromptRules().then(setAppPromptRules)
    void refreshActivePreset()
  }, [])

  const handlePromptLanguageChange = async (language: BuiltinPromptLanguage) => {
    if (language === promptLanguage || promptLanguageChanging) return

    const previousLanguage = promptLanguage
    setPromptLanguageChanging(true)
    try {
      await setBuiltinPromptLanguage(language)
      const nextPresets = await getPromptPresets(language)
      setPromptLanguage(language)
      setPresets(nextPresets)
      setPromptPresetsCache(nextPresets)
      setEditingPreset(null)
      await refreshActivePreset()
    } catch (error) {
      console.error('[AIInstructionsPage] Failed to switch built-in prompt language:', error)
      try {
        await setBuiltinPromptLanguage(previousLanguage)
      } catch (rollbackError) {
        console.error('[AIInstructionsPage] Failed to restore built-in prompt language:', rollbackError)
      }
      setPromptLanguage(previousLanguage)
    } finally {
      setPromptLanguageChanging(false)
    }
  }

  const handleSelectPreset = (id: string) => {
    // 立即更新 UI 与录音器缓存（无 IPC），持久化写入放到后台，避免快速切换时卡顿
    const target = presets.find((p) => p.id === id)
    setActivePresetKnown(id, target?.name || '')
    setActivePresetCache(id)
    void setActivePresetId(id)
  }

  const handleSavePreset = async (preset: PromptPreset) => {
    await savePromptPreset(preset)
    const nextPresets = await getPromptPresets()
    setPresets(nextPresets)
    setPromptPresetsCache(nextPresets)
    setEditingPreset(null)
    // The name may have changed, so refresh the active preset state (title bar/highlight).
    await refreshActivePreset()
  }

  const handleDeletePreset = async (id: string) => {
    await deletePromptPreset(id)
    const nextPresets = await getPromptPresets()
    setPresets(nextPresets)
    setPromptPresetsCache(nextPresets)
    // Clear the deleted preset's shortcut so no stale registration remains.
    await setPresetShortcut(id, '')
    await setPresetHiddenInTray(id, false)
    if (id === activePresetId) {
      await setActivePresetId('intent')
      await refreshPreset()
      await refreshActivePreset()
    }
  }

  const handleNewPreset = () => {
    setEditingPreset({
      id: Date.now().toString(36),
      name: '',
      systemPrompt: '',
    })
  }

  const handleStartEditing = (preset: PromptPreset) => {
    setEditingPreset(preset)
  }

  const handleCancelEditing = () => {
    setEditingPreset(null)
  }

  const handleMovePreset = async (from: number, to: number) => {
    await moveCustomPromptPreset(from, to)
    const nextPresets = await getPromptPresets()
    setPresets(nextPresets)
    setPromptPresetsCache(nextPresets)
  }

  /**
   * 应用规则的唯一写入口：先更新界面，再落库，最后刷新录音器缓存。
   * 数组顺序就是命中优先级（见 AppPromptRule 的注释），所以这里绝不排序。
   */
  const applyAppRules = async (nextRules: AppPromptRule[]) => {
    setAppPromptRules(nextRules)
    await saveAppPromptRules(nextRules)
    await refreshRecorderSettings()
  }

  const handleSaveAppRule = async (rule: AppPromptRule) => {
    await applyAppRules(appPromptRules.map((item) => (item.id === rule.id ? rule : item)))
  }

  /**
   * 开关即时生效，并且**启用时把规则挪到最前面**。
   *
   * 一是它这就成了优先级最高的规则（刚打开的那条最该说话）；二是内置规则有 9 条、
   * 默认全关，用户启用靠底部的一条（比如 QQ）后，它仍埋在一堆没启用的规则中间，
   * 得翻半页才找得到。置顶后"启用中的规则"自然聚在顶部。
   * 关闭不挪位置：让刚关掉的那条留在原处，方便反悔。
   */
  const handleToggleAppRule = async (ruleId: string, enabled: boolean) => {
    const target = appPromptRules.find((rule) => rule.id === ruleId)
    if (!target) return
    const updated = { ...target, enabled }
    await applyAppRules(enabled
      ? [updated, ...appPromptRules.filter((rule) => rule.id !== ruleId)]
      : appPromptRules.map((rule) => (rule.id === ruleId ? updated : rule)))
  }

  const handleMoveAppRule = async (from: number, to: number) => {
    const nextRules = moveItem(appPromptRules, from, to)
    if (nextRules === appPromptRules) return
    await applyAppRules(nextRules)
  }

  const handleCreateAppRule = async (draft: {
    name: string
    processNames: string[]
    presetId?: string
    promptAppend: string
  }) => {
    const id = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const rule: AppPromptRule = {
      id,
      appId: id,
      name: draft.name,
      builtin: false,
      enabled: true,
      presetId: draft.presetId,
      promptAppend: draft.promptAppend,
      matcher: { processNames: draft.processNames, windowTitleIncludes: [], windowClasses: [], automationIds: [] },
    }
    // 新建即启用，因此放到最前面（与"启用置顶"一致），也免得新规则被内置规则抢先命中
    await applyAppRules([rule, ...appPromptRules])
  }

  const handleDeleteAppRule = async (ruleId: string) => {
    await applyAppRules(appPromptRules.filter((rule) => rule.id !== ruleId))
  }

  const handleResetAppRule = async (ruleId: string) => {
    const fallback = BUILTIN_APP_RULES.find((rule) => rule.id === ruleId)
    if (!fallback) return
    // 只恢复内容，不动它在列表里的位置 —— 用户排好的顺序不该被"恢复默认"顺手打乱
    await applyAppRules(appPromptRules.map((rule) => (
      rule.id === ruleId ? { ...fallback, matcher: { ...fallback.matcher } } : rule
    )))
  }

  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="mb-2 text-2xl font-bold">{t('nav.aiInstructions')}</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        {t('aiInstructions.subtitle')}
      </p>

      <div className="space-y-6">
        <AIProofreadToggle />
        <HotwordPromptInjectToggle />
        <ContextAwareSection />

        <PromptPresetSection
          presets={presets}
          activePresetId={activePresetId}
          editingPreset={editingPreset}
          presetShortcuts={presetShortcuts}
          promptLanguage={promptLanguage}
          promptLanguageChanging={promptLanguageChanging}
          onSelectPreset={handleSelectPreset}
          onPromptLanguageChange={handlePromptLanguageChange}
          onStartNewPreset={handleNewPreset}
          onStartEditing={handleStartEditing}
          onEditingPresetChange={setEditingPreset}
          onCancelEditing={handleCancelEditing}
          onSavePreset={handleSavePreset}
          onDeletePreset={handleDeletePreset}
          onMovePreset={handleMovePreset}
          onSetPresetShortcut={(presetId, accelerator) => {
            void setPresetShortcut(presetId, accelerator)
          }}
          trayHiddenPresetIds={trayHiddenPresetIds}
          onSetPresetHiddenInTray={(presetId, hidden) => {
            void setPresetHiddenInTray(presetId, hidden)
          }}
        />

        <AppPromptRulesSection
          presets={presets}
          rules={appPromptRules}
          onSaveRule={handleSaveAppRule}
          onToggleRule={handleToggleAppRule}
          onMoveRule={handleMoveAppRule}
          onResetRule={handleResetAppRule}
          onCreateRule={handleCreateAppRule}
          onDeleteRule={handleDeleteAppRule}
        />
      </div>
    </div>
  )
}
