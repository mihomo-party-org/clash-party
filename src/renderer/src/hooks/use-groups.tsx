import React, { createContext, useContext, ReactNode } from 'react'
import useSWR, { KeyedMutator } from 'swr'
import { mihomoGroups } from '@renderer/utils/ipc'

interface GroupsContextType {
  groups: IMihomoMixedGroup[] | undefined
  mutate: KeyedMutator<IMihomoMixedGroup[]>
  showHidden: boolean
  setShowHidden: React.Dispatch<React.SetStateAction<boolean>>
}

const GroupsContext = createContext<GroupsContextType | undefined>(undefined)

export const GroupsProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [showHidden, setShowHidden] = React.useState(false)
  const retryTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearRetryTimer = React.useCallback((): void => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }, [])

  const { data: groups, mutate } = useSWR<IMihomoMixedGroup[]>(
    ['mihomoGroups', showHidden],
    () => mihomoGroups(showHidden),
    {
      refreshInterval: 30000,
      refreshWhenOffline: true,
      dedupingInterval: 1000,
      keepPreviousData: true,
      revalidateOnFocus: false,
      onSuccess: () => {
        clearRetryTimer()
      },
      onErrorRetry: (_error, _key, _config, revalidate, revalidateOpts) => {
        if (revalidateOpts.retryCount >= 15) return
        clearRetryTimer()
        const timeout = Math.min(200 * (revalidateOpts.retryCount + 1), 1000)
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null
          void revalidate(revalidateOpts)
        }, timeout)
      }
    }
  )

  React.useEffect(() => {
    const handler = (): void => {
      clearRetryTimer()
      void mutate()
    }
    const unsubscribeGroups = window.electron.ipcRenderer.on('groupsUpdated', handler)
    const unsubscribeCoreStarted = window.electron.ipcRenderer.on('core-started', handler)
    return () => {
      clearRetryTimer()
      unsubscribeGroups()
      unsubscribeCoreStarted()
    }
  }, [clearRetryTimer, mutate])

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
