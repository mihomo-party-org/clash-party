import { isLocalProfile } from '../../../shared/local-config'
import { useProfileConfig } from './use-profile-config'
import { useAppConfig } from './use-app-config'

export function useActiveProfile(): {
  currentProfileItem: IProfileItem | undefined
  isLocalActive: boolean
} {
  const { profileConfig } = useProfileConfig()
  const { appConfig } = useAppConfig()
  if (appConfig?.remoteCore?.enabled) return { currentProfileItem: undefined, isLocalActive: false }
  const currentProfileItem = profileConfig?.items.find((i) => i.id === profileConfig.current)
  return { currentProfileItem, isLocalActive: isLocalProfile(currentProfileItem) }
}
