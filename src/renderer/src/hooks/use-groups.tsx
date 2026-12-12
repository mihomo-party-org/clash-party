import React, { createContext, useContext, ReactNode } from 'react'
import useSWR, { KeyedMutator } from 'swr'
import { mihomoGroups } from '@renderer/utils/ipc'
import { useAppConfig } from './use-app-config'

interface GroupsContextType {
  groups: IMihomoMixedGroup[] | undefined
  mutate: KeyedMutator<IMihomoMixedGroup[]>
  showHidden: boolean
  setShowHidden: React.Dispatch<React.SetStateAction<boolean>>
}

const GroupsContext = createContext<GroupsContextType | undefined>(undefined)

export const GroupsProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { appConfig } = useAppConfig()
  const remote = appConfig?.remoteCore?.enabled === true
  const [showHidden, setShowHidden] = React.useState(false)
  const { data: groups, mutate } = useSWR<IMihomoMixedGroup[]>(
    ['mihomoGroups', showHidden],
    () => mihomoGroups(showHidden),
    {
      errorRetryInterval: 200,
      errorRetryCount: 10,
      refreshInterval: remote ? 0 : 30000,
      refreshWhenOffline: true,
      dedupingInterval: 5000,
      keepPreviousData: true,
      revalidateOnFocus: remote
    }
  )

  React.useEffect(() => {
    const handler = (): void => {
      mutate()
    }
    const unsubscribeGroups = window.electron.ipcRenderer.on('groupsUpdated', handler)
    const unsubscribeCoreStarted = window.electron.ipcRenderer.on('core-started', handler)
    return () => {
      unsubscribeGroups()
      unsubscribeCoreStarted()
    }
  }, [mutate])

  return (
    <GroupsContext.Provider value={{ groups, mutate, showHidden, setShowHidden }}>
      {children}
    </GroupsContext.Provider>
  )
}

export const useGroups = (): GroupsContextType => {
  const context = useContext(GroupsContext)
  if (context === undefined) {
    throw new Error('useGroups must be used within an GroupsProvider')
  }
  return context
}
