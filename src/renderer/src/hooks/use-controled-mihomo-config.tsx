import React, { createContext, useContext, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { showError } from '@renderer/utils/error-display'
import useSWR from 'swr'
import { getControledMihomoConfig, patchControledMihomoConfig as patch } from '@renderer/utils/ipc'

interface ControledMihomoConfigContextType {
  controledMihomoConfig: Partial<IMihomoConfig> | undefined
  mutateControledMihomoConfig: () => void
  patchControledMihomoConfig: (value: Partial<IMihomoConfig>) => Promise<void>
}

const ControledMihomoConfigContext = createContext<ControledMihomoConfigContextType | undefined>(
  undefined
)

function applyOptimisticConfigPatch(
  prev: Partial<IMihomoConfig> | undefined,
  value: Partial<IMihomoConfig>
): Partial<IMihomoConfig> | undefined {
  if (!prev) return prev
  return {
    ...prev,
    ...value,
    ...(value.tun ? { tun: { ...prev.tun, ...value.tun } } : {}),
    ...(value.dns ? { dns: { ...prev.dns, ...value.dns } } : {}),
    ...(value.sniffer ? { sniffer: { ...prev.sniffer, ...value.sniffer } } : {}),
    ...(value['geox-url'] ? { 'geox-url': { ...prev['geox-url'], ...value['geox-url'] } } : {})
  }
}

export const ControledMihomoConfigProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { t } = useTranslation()
  const { data: controledMihomoConfig, mutate: mutateControledMihomoConfig } = useSWR(
    'getControledMihomoConfig',
    () => getControledMihomoConfig()
  )

  const patchControledMihomoConfig = React.useCallback(
    async (value: Partial<IMihomoConfig>): Promise<void> => {
      void mutateControledMihomoConfig((prev) => applyOptimisticConfigPatch(prev, value), false)
      try {
        await patch(value)
      } catch (e) {
        await showError(e, t('common.error.updateCoreConfigFailed'))
      } finally {
        await mutateControledMihomoConfig()
      }
    },
    [mutateControledMihomoConfig, t]
  )

  React.useEffect(() => {
    const handler = (): void => {
      mutateControledMihomoConfig()
    }
    return window.electron.ipcRenderer.on('controledMihomoConfigUpdated', handler)
  }, [mutateControledMihomoConfig])

  return (
    <ControledMihomoConfigContext.Provider
      value={{ controledMihomoConfig, mutateControledMihomoConfig, patchControledMihomoConfig }}
    >
      {children}
    </ControledMihomoConfigContext.Provider>
  )
}

export const useControledMihomoConfig = (): ControledMihomoConfigContextType => {
  const context = useContext(ControledMihomoConfigContext)
  if (context === undefined) {
    throw new Error('useControledMihomoConfig must be used within a ControledMihomoConfigProvider')
  }
  return context
}
