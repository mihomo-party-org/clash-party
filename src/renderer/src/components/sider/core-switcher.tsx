import { Button, Tab, Tabs } from '@heroui/react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LuMonitor, LuServer } from 'react-icons/lu'
import useSWR from 'swr'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { mihomoVersion, restartCore } from '@renderer/utils/ipc'
import { showError } from '@renderer/utils/error-display'
import { parseRemoteControllerUrl } from '../../../../shared/remoteCore'

export default function CoreSwitcher({
  compact = false
}: {
  compact?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const { appConfig, selectCore, switchingCore } = useAppConfig()
  const target = appConfig?.remoteCore
  const controller = parseRemoteControllerUrl(target?.url ?? '')?.host
  const remote = target?.enabled
  const [disconnected, setDisconnected] = useState(false)
  const { data, error, mutate } = useSWR(controller ? 'mihomoVersion' : null, mihomoVersion, {
    shouldRetryOnError: false
  })
  useEffect(() => {
    if (!controller) return
    const lost = window.electron.ipcRenderer.on('remoteCoreDisconnected', () =>
      setDisconnected(true)
    )
    const ready = window.electron.ipcRenderer.on('core-started', () => {
      setDisconnected(false)
      void mutate()
    })
    return () => {
      lost()
      ready()
    }
  }, [controller, mutate])
  if (!target || !controller) return null
  const offline = disconnected || !!error
  const address = remote ? controller : t('remoteCore.local')
  const status = offline
    ? t('remoteCore.offline')
    : data
      ? t('remoteCore.online')
      : t('common.loading')
  const switchTarget = (enabled: boolean): void => {
    if (enabled !== remote && !switchingCore) void selectCore({ ...target, enabled })
  }
  if (compact) {
    const label = remote ? t('remoteCore.toLocal') : t('remoteCore.toRemote')
    return (
      <Button
        size="sm"
        isIconOnly
        className="mx-auto mb-2 shrink-0"
        variant="flat"
        color={offline ? 'danger' : remote ? 'primary' : 'default'}
        title={`${address} · ${status} · ${label}`}
        aria-label={label}
        onPress={() => switchTarget(!remote)}
      >
        {remote ? <LuServer size={18} /> : <LuMonitor size={18} />}
      </Button>
    )
  }
  return (
    <div className="mx-2 mt-2 rounded-xl bg-content1 p-2 shadow-small">
      <Tabs
        fullWidth
        size="sm"
        aria-label={t('remoteCore.target')}
        selectedKey={remote ? 'remote' : 'local'}
        color="primary"
        onSelectionChange={(key) => switchTarget(key === 'remote')}
      >
        <Tab
          key="local"
          title={
            <span className="flex items-center gap-1">
              <LuMonitor />
              {t('remoteCore.local')}
            </span>
          }
        />
        <Tab
          key="remote"
          title={
            <span className="flex items-center gap-1">
              <LuServer />
              {t('remoteCore.remote')}
            </span>
          }
        />
      </Tabs>
      <div
        className="mt-1.5 flex min-w-0 items-center gap-1.5 px-1 text-xs text-default-500"
        role="status"
      >
        <span
          className={`size-2 shrink-0 rounded-full ${offline ? 'bg-danger' : data ? 'bg-success' : 'bg-default-400'}`}
        />
        <span className="truncate" title={address}>
          {remote ? address : (data?.version ?? address)}
        </span>
        {offline && remote ? (
          <Button
            size="sm"
            className="ml-auto h-5 min-w-0 px-1 text-xs"
            variant="light"
            color="danger"
            title={t('remoteCore.reconnect')}
            onPress={async () => {
              try {
                await restartCore()
                await mutate()
              } catch (error) {
                await showError(error)
              }
            }}
          >
            {t('remoteCore.retry')}
          </Button>
        ) : (
          <span className="ml-auto shrink-0">{status}</span>
        )}
      </div>
    </div>
  )
}
