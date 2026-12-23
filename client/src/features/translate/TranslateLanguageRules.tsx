import { useId } from 'react'
import { ArrowRight } from 'lucide-react'
import { Select } from '@/components/ui/select'
import { useT } from '@/i18n/useT'
import {
  TRANSLATE_LANGUAGE_LABELS,
  TRANSLATE_LANGUAGES,
  withTranslateLanguage,
  type TranslateLanguage,
  type TranslateLanguages,
} from '@/services/translate/translateLanguages'

export default function TranslateLanguageRules({
  languages,
  onChange,
}: {
  languages: TranslateLanguages
  onChange: (languages: TranslateLanguages) => void
}) {
  const t = useT()
  const id = useId()
  const options = TRANSLATE_LANGUAGES.map((language) => ({
    value: language,
    label: t(TRANSLATE_LANGUAGE_LABELS[language]),
  }))
  const rows = [
    { slot: 'main', label: t('translate.otherLanguages') },
    { slot: 'alt', label: t(TRANSLATE_LANGUAGE_LABELS[languages.main]) },
  ] as const

  return (
    <div className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-3">
      {rows.map(({ slot, label }) => (
        <div key={slot} className="contents">
          <span id={`${id}-${slot}`} className="text-sm font-medium">{label}</span>
          <ArrowRight className="h-4 w-4 text-muted-foreground" aria-hidden />
          <Select
            value={languages[slot]}
            options={options}
            labelledBy={`${id}-${slot}`}
            onChange={(value) => onChange(withTranslateLanguage(languages, slot, value as TranslateLanguage))}
          />
        </div>
      ))}
    </div>
  )
}
