import KeycapShortcutInput from '@/features/settings/KeycapShortcutInput'
import { useT } from '@/i18n/useT'

export default function AskShortcutInput({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const t = useT()
  return (
    <KeycapShortcutInput
      value={value}
      onChange={onChange}
      owner="ask"
      label={t('askAi.shortcutLabel')}
      setLabel={t('askAi.shortcutSet')}
      hint={t('askAi.shortcutHint')}
      offHint={t('askAi.shortcutOffHint')}
      help={t('askAi.shortcutDesc')}
    />
  )
}
