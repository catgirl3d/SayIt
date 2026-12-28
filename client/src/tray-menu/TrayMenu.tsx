import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { AppWindow, Check, ChevronLeft, ChevronRight, Power, Wand2 } from 'lucide-react'
import { t } from '@/i18n'
import { useT } from '@/i18n/useT'
import { promptPresetDisplayName } from '@/i18n/displayNames'
import { displayAccelerator } from '@/lib/shortcutKeys'
import { SwitchTrack } from '@/components/ui/switch'

type TrayMenuPreset = { id: string; name: string; builtin: boolean; shortcut?: string }
export type TrayMenuSnapshot = { enabled: boolean; presets: TrayMenuPreset[]; activePresetId: string }
type TrayMenuView = 'root' | 'presets'

type TrayMenuOpenPayload = Partial<TrayMenuSnapshot>
type AiStatePayload = { enabled?: boolean }

const EMPTY_SNAPSHOT: TrayMenuSnapshot = { enabled: true, presets: [], activePresetId: '' }

function isSnapshotPayload(payload: TrayMenuOpenPayload | undefined): payload is TrayMenuSnapshot {
  return Boolean(payload)
    && Array.isArray(payload?.presets)
    && typeof payload?.activePresetId === 'string'
    && typeof payload?.enabled === 'boolean'
}

export default function TrayMenu() {
  useT()
  const [snapshot, setSnapshot] = useState<TrayMenuSnapshot>(EMPTY_SNAPSHOT)
  const [menuView, setMenuView] = useState<TrayMenuView>('root')
  const [animateView, setAnimateView] = useState(false)
  const [openCount, setOpenCount] = useState(0)
  const [switching, setSwitching] = useState(false)
  const firstItemRef = useRef<HTMLButtonElement>(null)
  const presetsItemRef = useRef<HTMLButtonElement>(null)
  const activePresetRef = useRef<HTMLButtonElement>(null)
  const snapshotVersion = useRef(0)
  const menuViewRef = useRef<TrayMenuView>('root')

  const resetViewSilently = useCallback(() => {
    menuViewRef.current = 'root'
    setAnimateView(false)
    setMenuView('root')
  }, [])

  const changeView = useCallback((next: TrayMenuView) => {
    menuViewRef.current = next
    setAnimateView(true)
    setMenuView(next)
    if (next === 'root') {
      requestAnimationFrame(() => presetsItemRef.current?.focus())
    }
  }, [])

  useEffect(() => {
    let disposed = false
    let enabledFromEvent: boolean | null = null
    const initialVersion = ++snapshotVersion.current
    void invoke<TrayMenuSnapshot>('get_tray_menu_snapshot')
      .then((next) => {
        if (disposed || initialVersion !== snapshotVersion.current) return
        setSnapshot(enabledFromEvent === null ? next : { ...next, enabled: enabledFromEvent })
      })
      .catch((error) => {
        console.error('[tray-menu] failed to load menu snapshot:', error)
      })

    const unlistenState = listen<AiStatePayload>('tray-ai-state', (event) => {
      const enabled = Boolean(event.payload?.enabled)
      enabledFromEvent = enabled
      setSnapshot((previous) => ({ ...previous, enabled }))
    })
    const unlistenOpen = listen<TrayMenuOpenPayload>('tray-menu-open', (event) => {
      const payload = event.payload
      if (isSnapshotPayload(payload)) {
        snapshotVersion.current += 1
        setSnapshot(payload)
      } else {
        if (typeof payload?.enabled === 'boolean') enabledFromEvent = payload.enabled
        setSnapshot((previous) => ({
          ...previous,
          enabled: Boolean(payload?.enabled ?? previous.enabled),
        }))
      }
      resetViewSilently()
      setOpenCount((count) => count + 1)
      requestAnimationFrame(() => firstItemRef.current?.focus())
    })
    const unlistenHidden = listen('tray-menu-hidden', () => {
      resetViewSilently()
    })

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (menuViewRef.current === 'presets') {
        changeView('root')
      } else {
        void invoke('hide_tray_menu')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      disposed = true
      window.removeEventListener('keydown', onKeyDown)
      void unlistenState.then((fn) => fn())
      void unlistenOpen.then((fn) => fn())
      void unlistenHidden.then((fn) => fn())
    }
  }, [changeView, resetViewSilently])

  useLayoutEffect(() => {
    if (menuView !== 'presets') return
    const active = activePresetRef.current
    if (!active) return
    active.focus()
    active.scrollIntoView?.({ block: 'nearest' })
  }, [menuView, snapshot.presets, snapshot.activePresetId, openCount])

  const openMain = () => void invoke('show_main_from_tray')

  const toggleAi = async () => {
    if (switching) return
    setSwitching(true)
    try {
      const next = await invoke<boolean>('toggle_tray_ai_enabled')
      setSnapshot((previous) => ({ ...previous, enabled: next }))
    } finally {
      setSwitching(false)
    }
  }

  const switchPreset = async (presetId: string) => {
    if (switching) return
    setSwitching(true)
    try {
      await invoke('tray_switch_preset', { presetId })
    } catch (error) {
      console.error('[tray-menu] switching preset failed:', error)
    } finally {
      setSwitching(false)
    }
  }

  const quit = () => void invoke('quit_from_tray')

  const activePreset = snapshot.presets.find((preset) => preset.id === snapshot.activePresetId)
  const activePresetName = activePreset ? promptPresetDisplayName(activePreset) : ''
  const presetsLabel = activePresetName
    ? t('tray.presetsCurrent', { name: activePresetName })
    : t('tray.presets')

  return (
    <div
      className={`tray-menu-shell${animateView ? ' tray-menu-shell--animated' : ''}`}
      role="menu"
      aria-label="SayIt"
    >
      {menuView === 'presets' ? (
        <div key="presets" className="tray-menu-view tray-menu-view-presets">
          <button
            className="tray-menu-item tray-menu-item--compact"
            role="menuitem"
            onClick={() => changeView('root')}
          >
            <span className="tray-menu-leading" aria-hidden>
              <ChevronLeft size={14} strokeWidth={1.8} />
            </span>
            <span>{t('tray.back')}</span>
          </button>

          <div className="tray-menu-divider tray-menu-divider--compact" role="separator" />

          <div className="tray-menu-presets" role="group" aria-label={t('tray.presets')}>
            {snapshot.presets.map((preset) => {
              const checked = preset.id === snapshot.activePresetId
              const label = promptPresetDisplayName(preset)
              const shortcut = preset.shortcut ? displayAccelerator(preset.shortcut).join('+') : ''
              return (
                <button
                  key={preset.id}
                  ref={checked ? activePresetRef : undefined}
                  className="tray-menu-item tray-menu-item--compact"
                  role="menuitemradio"
                  aria-checked={checked}
                  title={shortcut ? `${label} (${shortcut})` : label}
                  disabled={switching}
                  onClick={() => void switchPreset(preset.id)}
                >
                  <span className={`tray-menu-leading ${checked ? 'tray-menu-preset-check' : ''}`} aria-hidden>
                    {checked && <Check size={14} strokeWidth={1.8} />}
                  </span>
                  <span>{label}</span>
                  {shortcut && <span className="tray-menu-trailing">{shortcut}</span>}
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        <div key="root" className="tray-menu-view tray-menu-view-root">
          <button ref={firstItemRef} className="tray-menu-item" role="menuitem" onClick={openMain}>
            <span className="tray-menu-leading" aria-hidden>
              <AppWindow size={14} strokeWidth={1.8} />
            </span>
            <span>{t('tray.open')}</span>
          </button>

          <button
            className="tray-menu-item"
            role="menuitemcheckbox"
            aria-checked={snapshot.enabled}
            aria-label={t('tray.aiCleanupStatus', {
              label: t('tray.aiCleanup'),
              state: t(snapshot.enabled ? 'tray.on' : 'tray.off'),
            })}
            disabled={switching}
            onClick={() => void toggleAi()}
          >
            <span className={`tray-menu-leading tray-menu-ai-icon ${snapshot.enabled ? 'is-on' : ''}`} aria-hidden>
              <Wand2 size={14} strokeWidth={1.8} />
            </span>
            <span>{t('tray.aiCleanup')}</span>
            <span className="tray-menu-switch" aria-hidden>
              <SwitchTrack size="sm" checked={snapshot.enabled} />
            </span>
          </button>

          <div className="tray-menu-divider" role="separator" />

          <button
            ref={presetsItemRef}
            className="tray-menu-item"
            role="menuitem"
            aria-haspopup="menu"
            title={presetsLabel}
            disabled={switching}
            onClick={() => changeView('presets')}
          >
            <span className={`tray-menu-leading ${activePreset ? 'tray-menu-preset-check' : ''}`} aria-hidden>
              <Check size={14} strokeWidth={1.8} />
            </span>
            <span>{presetsLabel}</span>
            <span className="tray-menu-trailing" aria-hidden>
              <ChevronRight size={14} strokeWidth={1.8} />
            </span>
          </button>

          <div className="tray-menu-divider" role="separator" />

          <button className="tray-menu-item tray-menu-quit" role="menuitem" onClick={quit}>
            <span className="tray-menu-leading" aria-hidden>
              <Power size={14} strokeWidth={1.8} />
            </span>
            <span>{t('tray.quit')}</span>
          </button>
        </div>
      )}
    </div>
  )
}
