import { Loader2, Pause, Play } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { useT } from '@/i18n/useT'
import { formatElapsed } from '@/lib/timeFormat'
import type { RecordingPlayback } from './useRecordingPlayback'

/** Play / pause pill with the length of the recording. Shared by History and the Ask AI answers. */
export function RecordingPlayButton({ playback }: { playback: RecordingPlayback }) {
  const t = useT()
  const label = playback.playing ? t('record.pause') : t('record.play')

  return (
    <Tooltip content={label}>
      <button
        type="button"
        onClick={() => { void playback.toggle() }}
        disabled={playback.loading}
        className="inline-flex items-center gap-1.5 rounded-full border border-border py-1 pl-2 pr-2.5 text-xs tabular-nums text-foreground/75 transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        aria-label={label}
      >
        {playback.loading ? (
          <Loader2 className="h-3 w-3 animate-spin" />
        ) : playback.playing ? (
          <Pause className="h-3 w-3 fill-current text-primary" />
        ) : (
          <Play className="h-3 w-3 fill-current" />
        )}
        {playback.duration > 0 && formatElapsed(playback.duration)}
      </button>
    </Tooltip>
  )
}
