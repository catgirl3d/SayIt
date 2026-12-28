import KeycapShortcutInput from '@/features/settings/KeycapShortcutInput'
import { useT } from '@/i18n/useT'

export default function TranslateShortcutInput({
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
      owner="translate"
      label={t('translate.shortcutLabel')}
      setLabel={t('translate.shortcutSet')}
      hint={t('translate.shortcutChangeHint')}
      offHint={t('translate.shortcutOffHint')}
    />
  )
}
