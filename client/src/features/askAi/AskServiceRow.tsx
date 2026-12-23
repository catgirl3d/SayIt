import { useNavigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { useT } from '@/i18n/useT'
import type { RuntimeAiConfig } from '@/services/aiRuntimeConfig'
import { assessAiConfig, providerLabel } from '@/services/settings/aiProviderCatalog'

export default function AskServiceRow({ config }: { config: RuntimeAiConfig }) {
  const t = useT()
  const navigate = useNavigate()
  const complete = assessAiConfig(config).complete
  const model = config.model.trim()
  const summary = `${providerLabel(config.provider)}${model ? ` · ${model}` : ''}`

  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{t('askAi.serviceLabel')}</p>
        <p className={`mt-0.5 text-xs leading-relaxed ${complete ? 'truncate text-muted-foreground' : 'text-warning-strong'}`}>
          {complete ? summary : t('askAi.serviceMissing')}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={() => navigate('/ai-service')}
      >
        {t(complete ? 'askAi.serviceChange' : 'askAi.serviceSetUp')}
      </Button>
    </div>
  )
}
