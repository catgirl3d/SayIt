/**
 * Tauri IPC Bridge — 所有前端代码通过这个模块与 Rust 后端通信。
 */

import { invoke } from '@tauri-apps/api/core'
import { listen, emit } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'

import type { DiagnosticOccurrence, DiagnosticsPreview, PublicDiagnosticsEnvironment } from '../types/appApi'
import type { CapturedTextContext } from '@/types/appContext'
import type { UsageEventInput, UsageSummary } from '@/types/usage'

// Re-export for convenience
export { invoke, listen, emit }

// ─── Window Controls ───

export function minimize() {
  getCurrentWindow().minimize()
}

export function maximize() {
  getCurrentWindow().toggleMaximize()
}

export function close() {
  getCurrentWindow().close()
}

/** Re-applies the saved app icon to the running main window and to the app's shortcuts. */
export function refreshMainWindowIcon() {
  return invoke<void>('refresh_main_window_icon')
}

// ─── Overlay ───

/**
 * Bug 003 diagnostic helper — log overlay IPC failures to runtime events
 * (which mirror to sayit.log via appendDebugLog).
 */
function logOverlayIpcError(op: string, err: unknown) {
  try {
    // Lazy import to avoid circular dep with debugLog
    void import('./debugLog').then(({ addRuntimeEvent }) => {
      addRuntimeEvent('error', 'overlay-ipc', `${op} failed`, { error: String(err) })
    })
  } catch {
    console.error(`[overlay-ipc] ${op} failed:`, err)
  }
}

export interface OverlayHealthSnapshot {
  showId: number
  activeShowId: number
  activeGeneration: number
  acked: boolean
  ackGeneration: number
  ackLatencyMs: number
  recoveryStarted: boolean
  recoverySucceeded: boolean
  window: {
    handleExists: boolean
    visible?: boolean | null
    intersectsPrimary?: boolean
    position?: { x: number; y: number } | null
    size?: { width: number; height: number } | null
  }
}

/** 原子地更新状态并显示悬浮窗，返回本次显示的关联 id。 */
export function presentOverlay(data: unknown) {
  return invoke<number>('present_overlay', { data }).catch((err) => {
    logOverlayIpcError('present_overlay', err)
    return 0
  })
}

/** 兼容旧调用；新显示流程应优先使用 presentOverlay。 */
export function showOverlay() {
  return invoke<number>('show_overlay').catch((err) => {
    logOverlayIpcError('show_overlay', err)
    return 0
  })
}

export function hideOverlay() {
  return invoke<void>('hide_overlay').catch((err) => {
    logOverlayIpcError('hide_overlay', err)
  })
}

export function updateOverlay(data: unknown) {
  return invoke<void>('update_overlay_state', { data }).catch((err) => {
    logOverlayIpcError('update_overlay_state', err)
  })
}

export function overlayReady() {
  return invoke<void>('overlay_ready')
}

export function overlayRenderAck(data: unknown) {
  return invoke<void>('overlay_render_ack', { data })
}

export function getOverlayHealth(showId: number) {
  return invoke<OverlayHealthSnapshot>('get_overlay_health', { showId })
}

export type EscapeActionMode = 'off' | 'cancel_recording' | 'cancel_processing' | 'dismiss_fallback'

/** 只在悬浮窗需要响应全局 Esc 时开启；Rust 侧带超时保险，避免异常后永久吞键。 */
export function setEscapeActionMode(mode: EscapeActionMode, token = 0) {
  return invoke<void>('set_escape_action_mode', { mode, token })
}

export function dismissOverlayCard(token: number) {
  return emit('overlay-card-dismissed', { token })
}

// ─── Paste / Context ───

export function pasteText(text: string, hwnd?: string, focusHwnd?: string, restoreClipboard?: boolean) {
  return invoke<{
    ok: boolean
    strategy?: string
    reason?: string
    detail?: string
    attempts?: Array<{ strategy: string; ok: boolean; reason?: string; detail?: string }>
  }>('paste_text', {
    text,
    hwnd: hwnd || null,
    focusHwnd: focusHwnd || null,
    restoreClipboard: restoreClipboard ?? false,
  })
}

export function getProbeResult() {
  return invoke<Record<string, unknown>>('get_probe_result')
}

/** One native capture of the recording target: its app context and the insertion probe. */
export interface RecordingCapture {
  appContext: Record<string, unknown>
  probe: Record<string, unknown>
}

/**
 * The full capture of the recording target, including UI Automation. It waits on the target
 * application, so recording start awaits it only when it needs the UI Automation fields.
 */
export function getRecordingContext(includeTextContext = false) {
  return invoke<RecordingCapture>('get_recording_context', { includeTextContext })
}

/**
 * The selection of a VS Code-like editor, which hides it from the capture above. It uses the
 * clipboard: copies with a key press, then puts the old text back. Null outside such an editor.
 */
export function copyEditorSelection(hwnd: string) {
  return invoke<CapturedTextContext | null>('copy_editor_selection', { hwnd })
}

/**
 * The window part of the recording target capture: process, title, class and caret from Win32
 * alone, without UI Automation, so it answers at once even when the target application is busy.
 * Its probe carries `decisive`; when that is false, `editable` may come from the process-name
 * fallback only and must not be acted on.
 */
export function getRecordingWindow() {
  return invoke<RecordingCapture>('get_recording_window')
}

export function getActiveAppContext() {
  return invoke<Record<string, unknown> | null>('get_active_app_context')
}

export function getClientRuntimeInfo() {
  return invoke<{
    userId: string
    userName: string
    deviceId: string
    hostname: string
    clientVersion: string
    platform: string
    osVersion: string
    localIp: string
    systemLocale: string
    cpuCores: number
    memoryMb: number
  }>('get_client_runtime_info')
}

/**
 * Returns the system display language as an `en` / `uk` / `fr` frontend locale.
 *
 * This differs from `getClientRuntimeInfo().systemLocale`, which is a regional
 * formatting value used by diagnostics. The Rust resolver is shared by the tray
 * and the main interface so they cannot make different decisions.
 */
export function getSystemUiLanguage() {
  return invoke<string>('get_system_ui_language')
}

export function copyText(text: string) {
  return invoke('copy_text', { text })
}

// ─── 系统输出静音（录音期间防回采）───

/** 记录当前默认输出设备静音状态并将其静音。返回是否已处理。 */
export function muteSystemOutput() {
  return invoke<boolean>('mute_system_output')
}

/** 恢复到 muteSystemOutput 之前记录的静音状态。 */
export function restoreSystemOutput() {
  return invoke<boolean>('restore_system_output')
}

/** Ask the backend to keep the named capture endpoint initialized for the next dictation. */
export function holdMicEndpoint(label: string) {
  return invoke('mic_keeper_hold', { label })
}

/** Ask the backend to drop the initialized capture endpoint. */
export function releaseMicEndpoint() {
  return invoke('mic_keeper_release')
}

export function appendDebugLog(payload: unknown) {
  invoke('append_debug_log', { payload })
}

// ─── Store ───

export function storeGet(key: string) {
  return invoke<unknown>('store_get', { key })
}

export function storeSet(key: string, value: unknown) {
  return invoke('store_set', { key, value })
}

export function storeSetAppSettings(settings: Record<string, unknown>) {
  return invoke<void>('store_set_app_settings', { settings })
}

export function storeDelete(key: string) {
  return invoke('store_delete', { key })
}

export function waitForBackendTlsReady() {
  return invoke<void>('wait_for_backend_tls_ready')
}

/** The generic store commands reject `backendBaseUrl`; only these two may change it. */
export function storeSetBackendUrl(url: string) {
  return invoke<void>('store_set_backend_url', { url })
}

export function storeDeleteBackendUrl() {
  return invoke<void>('store_delete_backend_url')
}

export function usageRecord(event: UsageEventInput) {
  return invoke<void>('usage_record', { event })
}

export function usageSummary(sinceMs: number | null) {
  return invoke<UsageSummary>('usage_summary', { sinceMs })
}

export function usageClear() {
  return invoke<void>('usage_clear')
}

// ─── History ───

export function historyList(query?: { keyword?: string; favoriteOnly?: boolean; answeredOnly?: boolean; translationsOnly?: boolean; limit?: number; offset?: number }) {
  return invoke<unknown[]>('history_list', { query })
}

export function historyCount(query?: { keyword?: string; favoriteOnly?: boolean }) {
  return invoke<number>('history_count', { query })
}

export function historyAdd(record: unknown) {
  return invoke('history_add', { record })
}

export function historyUpdate(id: string, patch: Record<string, unknown>) {
  return invoke('history_update', { id, patch })
}

export function historyDelete(id: string) {
  return invoke('history_delete', { id })
}

export function historySetFavorite(id: string, favorite: boolean) {
  return invoke('history_set_favorite', { id, favorite })
}

export function historyClear() {
  return invoke('history_clear')
}

// ─── Export ───

export function saveTextExport(payload: {
  defaultPath: string
  content: string
}) {
  return invoke<string | null>('save_text_export', { payload })
}

// ─── Subtitle transcript journal ───

export function resolveSubtitleTranscriptDir(dir: string) {
  return invoke<string>('resolve_subtitle_transcript_dir', { dir: dir || null })
}

export function createSubtitleTranscript(dir: string, name: string) {
  return invoke<string>('create_subtitle_transcript', { dir: dir || null, name })
}

export function appendSubtitleTranscript(journalId: string, content: string) {
  return invoke<void>('append_subtitle_transcript', { journalId, content })
}

export function closeSubtitleTranscript(journalId: string) {
  return invoke<void>('close_subtitle_transcript', { journalId })
}

export function openSubtitleTranscriptFolder(dir: string) {
  return invoke<void>('open_subtitle_transcript_folder', { dir: dir || null })
}

// ─── Shortcuts ───

/** 前端内部广播：快捷键设置已变化，供页面（如首页提示）实时刷新显示。 */
export const SHORTCUTS_CHANGED_EVENT = 'sayit:shortcuts-changed'

export function notifyShortcutsChanged() {
  invoke('shortcuts_changed')
  // 同时在前端广播，让依赖快捷键显示的页面无需切换路由即可刷新
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SHORTCUTS_CHANGED_EVENT))
  }
}

export function testShortcut(accelerator: string) {
  return invoke<boolean>('test_shortcut', { accelerator })
}

/** 查询 PTT DOM code 对应按键当前是否真实物理按下（顺序与输入一致）。 */
export function getPTTPhysicalKeyStates(codes: string[]) {
  return invoke<boolean[]>('get_ptt_physical_key_states', { codes })
}

/**
 * 开始快捷键录制捕获（设置页点开录制时调用）。Rust 侧会：
 * - 底层鼠标钩子吞掉下一个侧键并通过 mouse-shortcut-captured 回报；
 * - 键盘钩子在录制期间放行 PTT/免提单键，不触发录音；
 * - 注销全部 global_shortcut，避免已绑定的组合键被系统抢走、录不进来。
 */
export function beginShortcutCapture() {
  return invoke('begin_shortcut_capture').catch(() => {})
}

/** 结束快捷键录制捕获（录制结束/取消时调用），并恢复 Rust 侧的热键注册。 */
export function endShortcutCapture() {
  return invoke('end_shortcut_capture').catch(() => {})
}

// ─── System ───

export function getAutoLaunch() {
  return invoke<boolean>('get_auto_launch')
}

export function setAutoLaunch(enable: boolean) {
  return invoke('set_auto_launch', { enable })
}

/**
 * Launch the installer and exit the app. Authorization lives entirely on the Rust
 * side: it only installs the exact package this process downloaded and verified
 * during this session, keyed by the manifest version/hash pair.
 */
export function installDownloadedUpdate(version: string, sha512: string) {
  return invoke<void>('install_downloaded_update', { version, sha512 })
}

/**
 * Download the installer from the fork release manifest URL to a fixed temp
 * directory. Rust validates the URL/version/hash again and authorizes the package
 * in-memory on success; returns nothing.
 */
export function downloadUpdate(url: string, version: string, sha512: string) {
  return invoke<void>('download_update', { url, version, sha512 })
}

/**
 * Fetch the fork update manifest through Rust (reqwest). The WebView cannot
 * fetch the GitHub release-asset redirect chain itself: GitHub sends no
 * Access-Control-Allow-Origin on that chain, so a frontend fetch always fails
 * CORS. The returned body is the raw manifest JSON; field validation stays in
 * updateChecker.ts.
 */
export function checkUpdateManifest(url: string) {
  return invoke<{ status: number; body: unknown | null }>('check_update_manifest', { url })
}

/**
 * One-way startup migration from the pre-fork update flow: delete the legacy
 * pendingUpdate setting without reading its file path and clear the fixed temp
 * update directory. Idempotent.
 */
export function clearLegacyUpdateArtifacts() {
  return invoke<void>('clear_legacy_update_artifacts')
}

// ─── Tray ───

/**
 * 把托盘右键菜单里「AI 整理」那一项刷成给定状态（文字上的开/关 + 状态图标）。
 *
 * 托盘菜单只在启动时建一次（Tauri v2 没有「菜单即将弹出」的钩子），
 * 所以界面里每次切开关都要主动回写，否则右键看到的是上一次的状态。
 */
export function setTrayAiEnabled(enabled: boolean) {
  return invoke<void>('set_tray_ai_enabled', { enabled }).catch(() => {})
}

/** 托盘右键切换了「AI 整理」（Rust 已落库，payload 是切换后的值）。 */
export function onAiCleanupChanged(cb: (enabled: boolean) => void) {
  const unlisten = listen<{ enabled?: boolean }>('ai-cleanup-changed', (event) => {
    cb(Boolean(event.payload?.enabled))
  })
  return () => {
    unlisten.then((fn) => fn())
  }
}

/** AI 整理快捷键被触发；前端负责更新内存、持久化和悬浮窗提示。 */
export function onAiCleanupToggleRequested(cb: () => void) {
  const unlisten = listen('toggle-ai-cleanup', () => cb())
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function setPTTLabConfig(data: unknown) {
  console.log('[bridge] setPTTLabConfig called', data)
  invoke('set_ptt_lab_config', { data }).catch((err) => {
    console.error('[bridge] setPTTLabConfig failed:', err)
  })
}

// ─── Audio Files ───

export function savePcmAsWav(id: string, pcmBase64: string, sampleRate?: number) {
  return invoke<string>('save_pcm_as_wav', { id, pcmBase64, sampleRate: sampleRate ?? null })
}

export function readAudioFile(filePath: string) {
  return invoke<string | null>('read_audio_file', { filePath })
}

export function saveRecordingToDownloads(filePath: string, fileName: string) {
  return invoke<string>('save_recording_to_downloads', { filePath, fileName })
}

export async function readAudioPcm(filePath: string): Promise<ArrayBuffer> {
  const result = await invoke<ArrayBuffer>('read_audio_pcm', { filePath })
  if (!(result instanceof ArrayBuffer)) {
    throw new Error('read_audio_pcm returned a non-ArrayBuffer response')
  }
  return result
}

/**
 * 录音文件是否还在。
 *
 * 保留期到了之后 Rust 只删文件、不清历史记录里的 audioFilePath，
 * 所以「记录里有路径」不等于「文件还在」，凡是依赖录音的入口都要先问这一句。
 */
export function audioFileExists(filePath: string) {
  return invoke<boolean>('audio_file_exists', { filePath })
}

export function deleteAudioFile(filePath: string) {
  return invoke('delete_audio_file', { filePath })
}

// ─── Diagnostics ───

export function getDiagnosticsPreview(issueOccurrence: DiagnosticOccurrence) {
  return invoke<DiagnosticsPreview>('get_diagnostics_preview', { data: { issueOccurrence } })
}

export function createPublicDiagnosticsBundle(data: {
  issueOccurrence: DiagnosticOccurrence
  environment: PublicDiagnosticsEnvironment
}) {
  return invoke<string>('create_public_diagnostics_bundle', { data })
}

export function copyDiagnosticsZip(source: string, destination: string) {
  return invoke<void>('copy_diagnostics_zip', { source, destination })
}

export function readLogFile(logType: string) {
  return invoke<string | null>('read_log_file', { logType })
}

export function openLogFolder() {
  return invoke('open_log_folder')
}

// ─── Event Listeners ───

export function onOverlayState(cb: (data: unknown) => void) {
  const unlisten = listen<unknown>('overlay-state', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onPTTDown(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('ptt-down', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onPTTUp(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('ptt-up', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onPTTTimeoutWarning(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('ptt-timeout-warning', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onToggleHandsFree(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('toggle-hands-free', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onAskDown(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('ask-down', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onAskUp(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('ask-up', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onTranslateSelection(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('translate-selection', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onEscapeAction(cb: (data: { mode: EscapeActionMode; token: number }) => void) {
  const unlisten = listen<{ mode: EscapeActionMode; token: number }>('escape-action', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onOverlayCardDismissed(cb: (data: { token: number }) => void) {
  const unlisten = listen<{ token: number }>('overlay-card-dismissed', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onMouseShortcutCaptured(cb: (data: { setting: string; vk: number }) => void) {
  const unlisten = listen<{ setting: string; vk: number }>('mouse-shortcut-captured', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}

export function onPTTLabEvent(cb: (data?: unknown) => void) {
  const unlisten = listen<unknown>('ptt-lab-event', (event) => cb(event.payload))
  return () => {
    unlisten.then((fn) => fn())
  }
}
