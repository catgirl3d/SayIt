import { useEffect, useState } from 'react'
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { listen } from '@tauri-apps/api/event'
import Sidebar, { SIDEBAR_ROUTE_ORDER } from './components/Sidebar'
import TitleBar from './components/TitleBar'
import WelcomeGuide from './components/WelcomeGuide'
import WorkModeMigrationDialog from './components/WorkModeMigrationDialog'
import Home from './pages/Home'
import AskAi from './pages/AskAi'
import Translate from './pages/Translate'
import FileTranscription from './pages/FileTranscription'
import SystemAudio from './pages/SystemAudio'
import History from './pages/History'
import Dictionary from './pages/Dictionary'
import VoiceEnginePage from './features/settings/VoiceEnginePage'
import AIServicePage from './features/settings/AIServicePage'
import AIInstructionsPage from './features/settings/AIInstructionsPage'
import AudioSettingsPage from './features/settings/AudioSettingsPage'
import ShortcutsSettingsPage from './features/settings/ShortcutsSettingsPage'
import GeneralSettingsPage from './features/settings/GeneralSettingsPage'
import AppearancePage from './features/settings/AppearancePage'
import PersonalizationPage from './features/settings/PersonalizationPage'
import DiagnosticsPage from './features/settings/DiagnosticsPage'
import About from './pages/About'
import { initRecorder, cleanup } from './services/recorder'
import { initTheme } from './stores/theme'
import { initAiEnabled } from './stores/aiEnabled'
import { initActivePreset } from './stores/activePreset'
import { getSetting, setSetting } from './services/store'
import { startUpdateService } from './features/update/autoUpdate'
import { startWebDavBackupService } from './features/backup/autoWebdavBackup'
import UpdateDialog from './features/update/UpdateDialog'
import * as bridge from './services/bridge'
import { systemAudioSession } from './services/systemAudio'
import { fileTranscriptionService } from './services/fileTranscription'
import { applyWorkMode } from './services/transcription/applyWorkMode'
import { completeDefaultServerMigration } from './services/defaultServerMigration'

interface AppProps {
  runtimeConfigReady: boolean
  needsWorkModeChoice: boolean
}

function resolvePageDirection(fromPathname: string | null, toPathname: string): 'up' | 'down' | 'none' {
  if (!fromPathname || fromPathname === toPathname) return 'none'
  const fromIdx = SIDEBAR_ROUTE_ORDER.indexOf(fromPathname)
  const toIdx = SIDEBAR_ROUTE_ORDER.indexOf(toPathname)
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return 'none'
  return toIdx > fromIdx ? 'down' : 'up'
}

export default function App({ runtimeConfigReady, needsWorkModeChoice }: AppProps) {
  const [showWelcome, setShowWelcome] = useState(false)
  const [workModeChoicePending, setWorkModeChoicePending] = useState(needsWorkModeChoice)
  // 首次挂载时先不渲染主界面，等 onboarding 检查完成再决定，避免"闪一下主页再进向导"
  const [onboardingChecked, setOnboardingChecked] = useState(false)
  const location = useLocation()
  const navigate = useNavigate()
  const [routeTransition, setRouteTransition] = useState<{ pathname: string; fromPathname: string | null }>({
    pathname: location.pathname,
    fromPathname: null,
  })
  if (routeTransition.pathname !== location.pathname) {
    setRouteTransition({ pathname: location.pathname, fromPathname: routeTransition.pathname })
  }
  const pageDirection = resolvePageDirection(routeTransition.fromPathname, routeTransition.pathname)

  // Initialize and clean up only once per mount/unmount; readiness is fixed at bootstrap.
  useEffect(() => {
    void initTheme().catch((error) => console.error('[App] Theme init error:', error))
    void initAiEnabled().catch((error) => console.error('[App] AI state init error:', error))
    void initActivePreset().catch((error) => console.error('[App] Preset init error:', error))
    void (async () => {
      try {
        // Restore the native file job before registering local capture entry points.
        await fileTranscriptionService.init()
      } catch (error) {
        console.error('[App] File transcription restore error:', error)
      }
      if (runtimeConfigReady && !needsWorkModeChoice) {
        try {
          await initRecorder()
        } catch (error) {
          console.error('[App] Recorder init error:', error)
        }
      }
      void startUpdateService().catch((error) => console.error('[App] Update service error:', error))
      void startWebDavBackupService().catch((error) => console.error('[App] WebDAV backup service error:', error))
    })()

    // 检查是否需要显示欢迎向导（仅首次安装）
    ;(async () => {
      try {
        const onboardedVersion = await getSetting<string>('onboardingVersion')
        if (!onboardedVersion) {
          setShowWelcome(true)
        }
      } catch {
        // Fallback gracefully
      } finally {
        setOnboardingChecked(true)
      }
    })()

    return () => {
      void systemAudioSession.stop().finally(cleanup)
    }
  }, [])

  // After an auto-update install, the watchdog process relaunches this app with --open-about
  useEffect(() => {
    const unlistenOpenAbout = listen('open-about', () => {
      navigate('/about')
    })
    return () => {
      void unlistenOpenAbout.then((fn) => fn())
    }
  }, [navigate])

  const handleWelcomeComplete = () => {
    setShowWelcome(false)
    void setSetting('onboardingVersion', __APP_VERSION__)
    // 向导完成后通知 Rust 端重新加载快捷键配置
    bridge.notifyShortcutsChanged()
  }

  if (!onboardingChecked) {
    return <div className="h-screen bg-background" />
  }

  return (
    <div className="flex h-screen flex-col">
      <TitleBar />
      <div className="flex flex-1 overflow-hidden">
        <Sidebar />
        <main className="flex-1 overflow-y-auto bg-background p-8">
          <div key={location.pathname} data-direction={pageDirection} className="page-enter">
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/ask-ai" element={<AskAi />} />
              <Route path="/translate" element={<Translate />} />
              <Route path="/files" element={<FileTranscription />} />
              <Route path="/system-audio" element={<SystemAudio />} />
              <Route path="/history" element={<History />} />
              <Route path="/favorites" element={<Navigate to="/history" replace />} />
              <Route path="/hotwords" element={<Dictionary />} />
              <Route path="/dictionary" element={<Navigate to="/hotwords" replace />} />
              <Route path="/voice-engine" element={<VoiceEnginePage />} />
              <Route path="/ai-instructions" element={<AIInstructionsPage />} />
              <Route path="/ai-service" element={<AIServicePage />} />
              <Route path="/audio" element={<AudioSettingsPage />} />
              <Route path="/shortcuts" element={<ShortcutsSettingsPage />} />
              <Route path="/general" element={<GeneralSettingsPage />} />
              <Route path="/settings" element={<Navigate to="/general" replace />} />
              <Route path="/appearance" element={<AppearancePage />} />
              <Route path="/usage" element={<PersonalizationPage />} />
              <Route path="/personalization" element={<Navigate to="/usage" replace />} />
              <Route path="/diagnostics" element={<DiagnosticsPage />} />
              <Route path="/about" element={<About />} />
            </Routes>
          </div>
        </main>
      </div>
      {showWelcome && <WelcomeGuide onComplete={handleWelcomeComplete} />}
      {workModeChoicePending && !showWelcome && (
        <WorkModeMigrationDialog
          onChoose={async (mode) => {
            await applyWorkMode(mode)
            await completeDefaultServerMigration()
            await initRecorder()
            setWorkModeChoicePending(false)
            navigate('/voice-engine')
          }}
        />
      )}
      <UpdateDialog />
    </div>
  )
}
