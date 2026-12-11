// Model storage location card for the secondary local-mode settings.

import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { FolderOpen, HardDrive, Info, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Feedback } from '@/components/ui/feedback'
import { Modal } from '@/components/ui/modal'
import { t } from '@/i18n'
import { useT } from '@/i18n/useT'
import type { ModelsDirInfo } from './localModeShared'

/** Model storage location: view / change / restore default. On change, downloaded models can optionally be migrated along. */
export function ModelsDirSection({
  info,
  onReload,
  onChanged,
}: {
  info: ModelsDirInfo | null
  onReload: () => Promise<void>
  onChanged: () => void
}) {
  useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Pending directory change: null = none; dir=null means restore the default.
  const [pending, setPending] = useState<{ dir: string | null } | null>(null)

  async function pickDir() {
    setError('')
    try {
      const selected = await open({ directory: true, multiple: false, title: t('local.pickDirTitle') })
      if (typeof selected !== 'string') return // Cancelled
      if (info && selected === info.current) return // Unchanged
      setPending({ dir: selected })
    } catch (err) {
      setError(String(err))
    }
  }

  function requestResetDefault() {
    if (!info || !info.is_custom) return
    setPending({ dir: null })
  }

  async function applyChange() {
    if (!pending) return
    setBusy(true)
    setError('')
    try {
      // Always migrate downloaded models to the new directory automatically
      await invoke<string>('set_models_dir', { dir: pending.dir, moveExisting: true })
      setPending(null)
      await onReload()
      onChanged() // Path changed; refresh the downloaded model list
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  const body = (
    <>
      <div className="mb-2 flex items-center gap-2">
        <HardDrive className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">{t('local.storageTitle')}</h2>
        <Tooltip variant="light" content={t('local.storageHelp')}>
          <Info className="h-3.5 w-3.5 cursor-help text-muted-foreground/50 transition-colors hover:text-muted-foreground" />
        </Tooltip>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[12rem] flex-1 items-center gap-1.5 rounded-md bg-muted/30 px-3 py-2">
          <code className="min-w-0 flex-1 select-all truncate text-xs text-muted-foreground" title={info?.current}>
            {info?.current || t('common.loading')}
          </code>
          {info?.is_custom && (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
              {t('local.storageCustom')}
            </span>
          )}
          <Tooltip content={t('local.openDir')}>
            <button
              type="button"
              aria-label={t('local.openDirAria')}
              onClick={() => void invoke<string>('open_models_folder')}
              className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden />
            </button>
          </Tooltip>
        </div>
        <Button size="sm" variant="outline" onClick={() => void pickDir()} disabled={busy}>
          {t('local.changeLocation')}
        </Button>
        {info?.is_custom && (
          <Button size="sm" variant="ghost" onClick={requestResetDefault} disabled={busy}>
            {t('local.restoreDefault')}
          </Button>
        )}
      </div>

      {error && <Feedback className="mt-3" tone="error" message={t('local.dirOpFailed')} detail={error} />}
    </>
  )

  const modal = pending && (
    <Modal
      title={pending.dir === null ? t('local.restoreDefaultTitle') : t('local.changeLocationTitle')}
      onClose={() => setPending(null)}
      locked={busy}
      panelClassName="w-[420px]"
    >
      <>
        <p className="mt-2 break-all text-sm text-muted-foreground">
          {t('local.newLocation', {
            dir: pending.dir === null ? info?.default_dir || t('local.defaultDir') : pending.dir,
          })}
        </p>
        <p className="mt-3 text-xs text-muted-foreground">{t('local.migrateNote')}</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={() => setPending(null)} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" onClick={() => void applyChange()} disabled={busy}>
            {busy ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
                {t('common.processing')}
              </>
            ) : (
              t('common.confirm')
            )}
          </Button>
        </div>
      </>
    </Modal>
  )

  return (
    <div className="p-6">
      {body}
      {modal}
    </div>
  )
}
