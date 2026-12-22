import { useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/i18n/useT'
import { useAiEnabled } from '@/hooks/useAiEnabled'
import { getRuntimeServerAiSource } from '@/services/transcription/serverAiSource'
import {
  dismissServerAiNotice,
  getServerAiNoticeState,
  isServerAiBannerVisible,
  subscribeServerAiNotice,
} from '@/services/transcription/serverAiNotice'

function ServerAiBannerContent() {
  const t = useT()
  const navigate = useNavigate()

  return (
    <div className="mb-6 flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3.5">
      <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-foreground">{t('serverAiBanner.title')}</p>
        <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">
          {t('serverAiBanner.body')}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-2.5 h-7 px-3 text-xs"
          onClick={() => navigate('/ai-service')}
        >
          {t('serverAiBanner.configure')}
        </Button>
      </div>
      <button
        type="button"
        onClick={() => void dismissServerAiNotice()}
        className="shrink-0 rounded-full p-1 text-muted-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground"
        aria-label={t('notice.dismiss')}
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}

export default function ServerAiBanner() {
  const aiEnabled = useAiEnabled()
  const state = useSyncExternalStore(subscribeServerAiNotice, getServerAiNoticeState)
  const visible = isServerAiBannerVisible({
    aiEnabled,
    aiSource: getRuntimeServerAiSource(),
    state,
  })
  if (!visible) return null
  return <ServerAiBannerContent />
}
