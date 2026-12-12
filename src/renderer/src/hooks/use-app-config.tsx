import React, { ReactNode, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { showError } from '@renderer/utils/error-display'
import { getAppConfig, patchAppConfig as patch, switchCore } from '@renderer/utils/ipc'
import { createConfigContext } from './create-config-context'

const { Provider, useConfig } = createConfigContext<IAppConfig>({
  swrKey: 'getAppConfig',
  fetcher: getAppConfig,
  ipcEvent: 'appConfigUpdated'
})

interface AppConfigContextType {
  appConfig: IAppConfig | undefined
  mutateAppConfig: () => void
  patchAppConfig: (value: Partial<IAppConfig>) => Promise<void>
  switchingCore: boolean
  selectCore: (next: IRemoteCoreSettings) => Promise<void>
}

export const AppConfigProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  return (
    <Provider>
      <AppConfigContextWrapper>{children}</AppConfigContextWrapper>
    </Provider>
  )
}

const AppConfigContextWrapper: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { config, mutate } = useConfig()
  const { t } = useTranslation()
  const [switchingCore, setSwitchingCore] = useState(false)

  const selectCore = useCallback(
    async (next: IRemoteCoreSettings): Promise<void> => {
      setSwitchingCore(true)
      try {
        await switchCore(next)
        // Discard the previous target's SWR, connection history and log caches together.
        window.location.reload()
      } catch (error) {
        setSwitchingCore(false)
        await mutate()
        await showError(error, t('remoteCore.switchFailed'))
      }
    },
    [mutate, t]
  )

  const patchAppConfig = useCallback(
    async (value: Partial<IAppConfig>): Promise<void> => {
      try {
        await patch(value)
      } catch (e) {
        await showError(e, t('common.error.updateAppConfigFailed'))
      } finally {
        mutate()
      }
    },
    [mutate, t]
  )

  return (
    <AppConfigContext.Provider
      value={{
        appConfig: config,
        mutateAppConfig: mutate,
        patchAppConfig,
        switchingCore,
        selectCore
      }}
    >
      {children}
    </AppConfigContext.Provider>
  )
}

const AppConfigContext = React.createContext<AppConfigContextType | undefined>(undefined)

export const useAppConfig = (): AppConfigContextType => {
  const context = React.useContext(AppConfigContext)
  if (!context) {
    throw new Error('useAppConfig must be used within an AppConfigProvider')
  }
  return context
}
