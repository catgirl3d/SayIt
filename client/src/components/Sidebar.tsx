import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import {
  ChevronRight,
  Home,
  FileText,
  Clock,
  BookOpen,
  AudioLines,
  Sparkles,
  Wand2,
  Mic,
  Keyboard,
  Sliders,
  Palette,
  BarChart3,
  Stethoscope,
  Info,
  Server,
  ServerOff,
  Cpu,
  Cloud,
  Captions,
  MessageCircleQuestion,
  Languages,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/tooltip'
import AlphaBadge from '@/components/AlphaBadge'
import { useConnectionStatus } from '@/hooks/useConnectionStatus'
import { getModeStatus, refreshModeStatus, subscribeModeStatus } from '@/stores/modeStatus'
import SessionStatusDot from '@/features/systemAudio/SessionStatusDot'
import { hasAvailableUpdate } from '@/features/update/autoUpdate'
import { useUpdateState } from '@/features/update/useUpdateState'
import type { TranslationKey } from '@/i18n'
import { useT } from '@/i18n/useT'
import { systemAudioSession } from '@/services/systemAudio'

interface NavItemDef {
  to: string
  icon: typeof Home
  labelKey: TranslationKey
  /** Shows the shared "Alpha" marker after the label. */
  alpha?: boolean
}

/**
 * Navigation items store i18n keys instead of literal text:
 * When changing languages, module-level string constants are evaluated only once.
 * Storing i18n translation keys ensures navigation labels react dynamically to language switches.
 */
const workspaceNavItems: readonly NavItemDef[] = [
  { to: '/', icon: Home, labelKey: 'nav.home' },
  { to: '/ask-ai', icon: MessageCircleQuestion, labelKey: 'nav.askAi', alpha: true },
  { to: '/translate', icon: Languages, labelKey: 'nav.translate', alpha: true },
  { to: '/files', icon: FileText, labelKey: 'nav.files', alpha: true },
  { to: '/system-audio', icon: Captions, labelKey: 'nav.systemAudio', alpha: true },
  { to: '/history', icon: Clock, labelKey: 'nav.history' },
  { to: '/hotwords', icon: BookOpen, labelKey: 'nav.hotwords' },
]

const aiNavItems = [
  { to: '/voice-engine', icon: AudioLines, labelKey: 'nav.voiceEngine' },
  { to: '/ai-service', icon: Sparkles, labelKey: 'nav.aiService' },
  { to: '/ai-instructions', icon: Wand2, labelKey: 'nav.aiInstructions' },
] as const satisfies readonly NavItemDef[]

const systemNavItems = [
  { to: '/general', icon: Sliders, labelKey: 'nav.general' },
  { to: '/audio', icon: Mic, labelKey: 'nav.audio' },
  { to: '/shortcuts', icon: Keyboard, labelKey: 'nav.shortcuts' },
  { to: '/appearance', icon: Palette, labelKey: 'nav.appearance' },
  { to: '/usage', icon: BarChart3, labelKey: 'nav.personalization' },
  { to: '/diagnostics', icon: Stethoscope, labelKey: 'nav.diagnostics' },
] as const satisfies readonly NavItemDef[]

const footerNavItems = [
  { to: '/about', icon: Info, labelKey: 'nav.about' },
] as const satisfies readonly NavItemDef[]

/** Visual top-to-bottom route order in the sidebar, used for directional page transitions. */
export const SIDEBAR_ROUTE_ORDER: readonly string[] = [
  ...workspaceNavItems,
  ...aiNavItems,
  ...systemNavItems,
  ...footerNavItems,
].map((item) => item.to)

function NavItem({
  to,
  icon: Icon,
  label,
  alpha,
  indicator,
}: {
  to: string
  icon: typeof Home
  label: string
  alpha?: boolean
  /** Replaces the alpha badge when present. */
  indicator?: ReactNode
}) {
  return (
    <NavLink
      to={to}
      end={to === '/'}
      className={({ isActive }) =>
        cn(
          'sidebar-nav-item relative flex items-center gap-2.5 rounded-lg py-1.5 pl-3 pr-2.5 text-xs transition-colors duration-200 ease-out',
          isActive
            ? 'bg-sidebar-item-active font-medium text-sidebar-text-active'
            : 'text-sidebar-text hover:bg-sidebar-item-hover hover:text-sidebar-text-active',
        )
      }
    >
      {({ isActive }) => (
        <>
          {isActive && (
            <span
              aria-hidden
              className="sidebar-active-bar absolute bottom-1.5 left-[3px] top-1.5 w-[3px] rounded-sm bg-primary"
            />
          )}
          <Icon className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{label}</span>
          {indicator ?? (alpha && <AlphaBadge />)}
        </>
      )}
    </NavLink>
  )
}

/** One sidebar navigation group container. */
function NavGroup({ children, className = 'space-y-1', id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <div id={id} className={className}>
      {children}
    </div>
  )
}

const settingsItemsId = 'sidebar-settings-items'

function isSettingsPath(pathname: string) {
  return systemNavItems.some(({ to }) => pathname === to || pathname.startsWith(`${to}/`))
}

/**
 * The settings group stays folded until the user opens it, so the sidebar leads with the workspace
 * and the voice and AI pages. Opening is sticky: the group stays as the user left it while they move
 * between pages, and only landing on one of its pages (a link from elsewhere, a deep link) opens it,
 * so the highlighted entry is never hidden. A folded group that holds the current page keeps an
 * accent on its heading.
 */
function SettingsSection() {
  const t = useT()
  const { pathname } = useLocation()
  const onSettingsPage = isSettingsPath(pathname)
  const [open, setOpen] = useState(onSettingsPage)
  const [seenPathname, setSeenPathname] = useState(pathname)
  // Adjusted while rendering rather than in an effect, so the active entry is never painted hidden.
  if (seenPathname !== pathname) {
    setSeenPathname(pathname)
    if (onSettingsPage) setOpen(true)
  }
  const currentPageFolded = onSettingsPage && !open

  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={settingsItemsId}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-md px-2.5 pb-1 text-left text-[10px] font-semibold uppercase tracking-wider transition-colors hover:text-sidebar-text-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          currentPageFolded ? 'text-sidebar-text-active' : 'text-muted-foreground/70',
        )}
      >
        <span>{t('nav.section.settings')}</span>
        {currentPageFolded && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-sidebar-text-active" />}
        <ChevronRight aria-hidden className={cn('ml-auto h-3 w-3 shrink-0 transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <NavGroup id={settingsItemsId}>
          {systemNavItems.map(({ to, icon, labelKey }) => (
            <NavItem key={to} to={to} icon={icon} label={t(labelKey)} />
          ))}
        </NavGroup>
      )}
    </div>
  )
}

function IconOnlyNavItem({
  to,
  icon: Icon,
  label,
  iconClassName,
}: {
  to: string
  icon: typeof Home
  label: string
  iconClassName?: string
}) {
  return (
    <Tooltip content={label}>
      <NavLink
        to={to}
        end={to === '/'}
        aria-label={label}
        className={({ isActive }) =>
          cn(
            'sidebar-nav-item flex items-center justify-center rounded-lg p-2 transition-colors duration-200 ease-out',
            isActive ? 'bg-sidebar-item-active text-sidebar-text-active' : 'text-sidebar-text hover:bg-sidebar-item-hover hover:text-sidebar-text-active',
          )
        }
      >
        <Icon className={cn('h-4 w-4', iconClassName)} aria-hidden />
      </NavLink>
    </Tooltip>
  )
}

/**
 * Bottom sidebar icons.
 *
 * When a newer version is available, we deliberately DO NOT add an extra icon.
 * Instead, we pulse the "About" icon in green and update its tooltip to "New version available".
 * The About page is the natural place for updates where users can read release notes and press "Download and install".
 * Availability is metadata-only (nothing downloaded yet); the green highlight marks a
 * verified fact — a newer fork release exists — so it does not violate the ModeIndicator neutrality rule.
 */
function FooterIcons() {
  const t = useT()
  const update = useUpdateState()
  const updateAvailable = hasAvailableUpdate(update)
  const nextVersion = update.versionInfo?.latestVersion || ''

  return (
    <div className="flex items-center justify-between">
      <NavGroup className="flex items-center gap-1">
        {footerNavItems.map(({ to, icon, labelKey }) => {
          const highlight = updateAvailable && to === '/about'
          return (
            <IconOnlyNavItem
              key={to}
              to={to}
              icon={icon}
              label={highlight ? t('update.aboutTooltip', { version: nextVersion }) : t(labelKey)}
              iconClassName={highlight ? 'text-success animate-pulse' : undefined}
            />
          )
        })}
      </NavGroup>
      <ModeIndicator />
    </div>
  )
}

/**
 * Server mode connection state indicator.
 * Only the server mode has an active, continuous heartbeat connection (30s interval),
 * allowing it to report real-time status (connected/connecting/disconnected/error).
 */
const statusConfig = {
  connected: { icon: Server, color: 'text-success', labelKey: 'connection.connected' },
  connecting: { icon: Server, color: 'text-warning animate-pulse', labelKey: 'connection.connecting' },
  disconnected: { icon: ServerOff, color: 'text-muted-foreground', labelKey: 'connection.disconnected' },
  error: { icon: ServerOff, color: 'text-destructive', labelKey: 'connection.error' },
} as const satisfies Record<string, { icon: typeof Server; color: string; labelKey: TranslationKey }>

const modeIndicatorLinkClassName =
  'sidebar-nav-item flex items-center justify-center rounded-lg p-2 transition-colors duration-200 ease-out hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/**
 * Engine status indicator at the bottom-left of the sidebar.
 *
 * Local and Cloud API modes use neutral monochrome styling without falsely indicating a "green/ready" state,
 * because configuration completeness alone does not guarantee API key validity or model loading capability.
 * Only confirmed blocking errors transition to warning colors.
 */
function ModeIndicator() {
  const t = useT()
  const status = useConnectionStatus()
  const { mode, detail, ready, blockedReason } = useSyncExternalStore(subscribeModeStatus, getModeStatus)

  useEffect(() => { void refreshModeStatus() }, [])

  if (mode === 'server') {
    const { icon: StatusIcon, color, labelKey } = statusConfig[status]
    const tip = t('mode.tooltipDetail', { mode: t('mode.server'), detail: t(labelKey) })
    return (
      <Tooltip content={tip}>
        <Link
          to="/voice-engine"
          aria-label={`${t('nav.voiceEngine')} — ${tip}`}
          className={modeIndicatorLinkClassName}
        >
          <StatusIcon className={cn('h-4 w-4', color)} />
        </Link>
      </Tooltip>
    )
  }

  const Icon = mode === 'local' ? Cpu : Cloud
  const title = mode === 'local' ? t('mode.local') : t('mode.cloudApi')
  const notReady = ready === false
  const tip = notReady
    ? t('mode.tooltipNotReady', { mode: title, reason: blockedReason || t('mode.notReadyFallback') })
    : detail ? t('mode.tooltipDetail', { mode: title, detail }) : title

  return (
    <Tooltip content={tip}>
      <Link
        to="/voice-engine"
        aria-label={`${t('nav.voiceEngine')} — ${tip}`}
        className={modeIndicatorLinkClassName}
      >
        <Icon className={cn('h-4 w-4', notReady ? 'text-warning' : 'text-sidebar-text')} />
      </Link>
    </Tooltip>
  )
}

export default function Sidebar() {
  const t = useT()
  // The computer-subtitles session outlives its page, so its nav entry shows the live state.
  const systemAudioState = useSyncExternalStore(systemAudioSession.subscribe, () => systemAudioSession.getSnapshot().state)
  const systemAudioIndicator = systemAudioState === 'idle'
    ? undefined
    : (
      <>
        <SessionStatusDot state={systemAudioState} />
        <span className="sr-only">{t(`systemAudio.status.${systemAudioState}`)}</span>
      </>
    )

  return (
    <nav className="flex w-52 flex-col border-r border-sidebar-border bg-sidebar py-3">
      <div className="flex-1 space-y-4 overflow-y-auto px-2">
        {/* Workspace */}
        <div className="space-y-1">
          <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
            {t('nav.section.workspace')}
          </div>
          <NavGroup>
            {workspaceNavItems.map(({ to, icon, labelKey, alpha }) => (
              <NavItem
                key={to}
                to={to}
                icon={icon}
                label={t(labelKey)}
                alpha={alpha}
                indicator={to === '/system-audio' ? systemAudioIndicator : undefined}
              />
            ))}
          </NavGroup>
        </div>

        {/* Voice & AI */}
        <div className="space-y-1">
          <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
            {t('nav.section.ai')}
          </div>
          <NavGroup>
            {aiNavItems.map(({ to, icon, labelKey }) => (
              <NavItem key={to} to={to} icon={icon} label={t(labelKey)} />
            ))}
          </NavGroup>
        </div>

        {/* System Settings */}
        <SettingsSection />
      </div>

      <div className="border-t border-sidebar-border px-3 pt-3">
        <FooterIcons />
      </div>
    </nav>
  )
}
