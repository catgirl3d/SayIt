import { Link } from 'react-router-dom'
import { useT } from '@/i18n/useT'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { assessAiConfig, providerLabel } from '@/services/settings/aiProviderCatalog'

export default function TranslateServiceRow({
  config,
  dedicated,
}: {
  config: RuntimeAiConfig
  /** The service is the one chosen for selection edits, not the active AI service. */
  dedicated: boolean
}) {
  const t = useT()
  const complete = assessAiConfig(config).complete
  const model = config.model.trim()
  const service = `${providerLabel(config.provider)}${model ? ` · ${model}` : ''}`

  return (
    <div className="flex items-center justify-between gap-4">
      <p className={`min-w-0 text-xs leading-relaxed ${complete ? 'truncate text-muted-foreground' : 'text-warning-strong'}`}>
        {complete ? t('translate.service', { service }) : t('translate.serviceMissing')}
      </p>
      <Link
        to={dedicated ? '/ai-instructions' : '/ai-service'}
        className="shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline"
      >
        {t(complete ? 'translate.serviceChange' : 'translate.serviceSetUp')}
      </Link>
    </div>
  )
}
