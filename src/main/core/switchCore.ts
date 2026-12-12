import i18next from 'i18next'
import { getAppConfig, patchAppConfig } from '../config'
import { triggerSysProxy } from '../sys/sysproxy'
import { setLocalServicesEnabled } from '../utils/init'
import { managerLogger } from '../utils/logger'
import { replaceCore } from './manager'
import { checkHighPrivilegeCore, getSessionAdminStatus } from './permissions'
import { configureRemoteCore, getCoreSettings } from './remoteCore'
import { checkRemoteTarget } from './remoteProxy'

let switching = false

export function isSwitchingCore(): boolean {
  return switching
}

export async function switchCore(next: IRemoteCoreSettings): Promise<void> {
  if (switching) throw new Error(i18next.t('remoteCore.switching'))
  switching = true
  try {
    const previous = getCoreSettings()
    if (!next.enabled && !previous?.enabled) {
      await patchAppConfig({ remoteCore: next })
      configureRemoteCore(next)
      return
    }
    if (next.enabled) {
      await checkRemoteTarget(next)
    } else if (
      process.platform === 'win32' &&
      !getSessionAdminStatus() &&
      (await checkHighPrivilegeCore())
    ) {
      throw new Error(i18next.t('core.highPrivilege.message'))
    }

    const { sysProxy } = await getAppConfig()
    if (!previous?.enabled) {
      try {
        await setLocalServicesEnabled(false)
      } catch (error) {
        await setLocalServicesEnabled(true)
        throw error
      }
    }
    try {
      await replaceCore(next)
      if (sysProxy.enable) await triggerSysProxy(true, { force: true })
      await patchAppConfig({ remoteCore: next })
    } catch (error) {
      try {
        await replaceCore(previous)
        if (sysProxy.enable) await triggerSysProxy(true, { force: true })
      } catch (rollbackError) {
        throw new Error(`${error} · ${i18next.t('remoteCore.rollbackFailed')} ${rollbackError}`)
      } finally {
        if (!previous?.enabled) await setLocalServicesEnabled(true)
      }
      throw error
    }
    if (!next.enabled) {
      await setLocalServicesEnabled(true).catch((error) =>
        managerLogger.warn('Could not resume all local services', error)
      )
    }
  } finally {
    switching = false
  }
}
