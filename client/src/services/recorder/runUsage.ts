import * as bridge from '../bridge'
import { addRuntimeEvent } from '../debugLog'
import { getUserStats } from '../personalization/store'
import { recordUsage } from '../store'
import { buildStatsAppId } from './helpers'
import type { RecorderSettings } from './recorderSettings'
import type { RunSnapshot } from './runContext'

/**
 * Records one completed dictation in the usage log, then refreshes the personalization profile
 * that is derived from it. Never rejects: a failure is logged and the delivery goes on.
 */
export async function recordRunUsage(
  run: RunSnapshot,
  usage: { text: string; durationSec: number },
  settings: RecorderSettings,
): Promise<void> {
  const { promptResolution } = run
  const charCount = usage.text.length
  const appId = buildStatsAppId(run.appContext, promptResolution?.appId)
  try {
    await recordUsage({
      charCount,
      durationSec: usage.durationSec,
      appId,
      workMode: run.workMode,
      promptPresetId: promptResolution?.preset.id,
    })
  } catch (error) {
    addRuntimeEvent('warn', 'personalization', 'failed to record usage', {
      error: String(error),
      runId: run.runId,
    })
    return
  }
  void bridge.emit('stats-updated')

  const refreshVersion = settings.beginUserStatsRefresh()
  try {
    const nextStats = await getUserStats()
    if (!settings.applyUserStats(nextStats, refreshVersion)) return
    addRuntimeEvent('info', 'personalization', 'usage recorded', {
      appId,
      appName: promptResolution?.appName,
      charCount,
      totalWords: nextStats.totalWords,
      totalSessions: nextStats.totalSessions,
    })
  } catch (error) {
    if (!settings.isLatestUserStatsRefresh(refreshVersion)) return
    addRuntimeEvent('warn', 'personalization', 'failed to refresh usage profile', { error: String(error) })
  }
}
