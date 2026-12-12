import { Button, Chip, Input, Switch, Tab, Tabs, Tooltip } from '@heroui/react'
import BasePage from '@renderer/components/base/base-page'
import { showErrorSync } from '@renderer/utils/error-display'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import {
  getTunElevationStatus,
  grantTunPermissions,
  restartCore,
  setupFirewall,
  uninstallTunService
} from '@renderer/utils/ipc'
import { platform } from '@renderer/utils/init'
import { ipCIDRValidator } from '@renderer/utils/validate'
import PubSub from 'pubsub-js'
import React, { Key, useCallback, useEffect, useState } from 'react'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { MdDeleteForever, MdInstallDesktop } from 'react-icons/md'
import { useTranslation } from 'react-i18next'
import { DEFAULT_MIHOMO_TUN_CONFIG, getDefaultMihomoTunDevice } from '../../../shared/appConfig'

const CORE_VERSION_LABEL_KEYS: Record<string, string> = {
  mihomo: 'mihomo.stableVersion',
  'mihomo-alpha': 'mihomo.alphaVersion',
  'mihomo-smart': 'mihomo.smartVersion',
  'mihomo-specific': 'mihomo.specificVersion'
}

const Tun: React.FC = () => {
  const { t } = useTranslation()
  const { controledMihomoConfig, patchControledMihomoConfig } = useControledMihomoConfig()
  const { appConfig, patchAppConfig } = useAppConfig()
  const { autoSetDNS = true } = appConfig || {}
  const { tun } = controledMihomoConfig || {}
  const [loading, setLoading] = useState(false)
  const [authorizing, setAuthorizing] = useState(false)
  const [uninstalling, setUninstalling] = useState(false)
  const [elevationStatus, setElevationStatus] = useState<ITunElevationStatus | null>(null)

  const refreshElevationStatus = useCallback(async (): Promise<void> => {
    if (platform !== 'linux') return
    try {
      setElevationStatus(await getTunElevationStatus())
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    void refreshElevationStatus()
  }, [refreshElevationStatus, appConfig?.core, appConfig?.specificVersion, tun?.enable])

  useEffect(() => {
    if (platform !== 'linux') return
    const token = PubSub.subscribe('mihomo-core-changed', () => {
      void refreshElevationStatus()
    })
    return () => {
      PubSub.unsubscribe(token)
    }
  }, [refreshElevationStatus])

  const handleGrantPermissions = async (notificationKey: string): Promise<void> => {
    setAuthorizing(true)
    try {
      await grantTunPermissions()
      new Notification(t(notificationKey))
      await restartCore()
    } catch (e) {
      if (!String(e).includes('Authentication cancelled')) {
        showErrorSync(e, t('common.error.coreAuthFailed'))
      }
    } finally {
      setAuthorizing(false)
      await refreshElevationStatus()
    }
  }

  const handleUninstallService = async (): Promise<void> => {
    setUninstalling(true)
    try {
      await uninstallTunService()
      new Notification(t('tun.notifications.serviceUninstallSuccess'))
    } catch (e) {
      if (!String(e).includes('Authentication cancelled')) {
        showErrorSync(e, t('common.error.coreAuthFailed'))
      }
    } finally {
      setUninstalling(false)
      await refreshElevationStatus()
    }
  }

  const renderElevationActionButton = (options: {
    kind: 'install' | 'remove'
    label: string
    loading: boolean
    onPress: () => void
  }): React.ReactNode => (
    <Tooltip content={options.label} placement="bottom-end">
      <Button
        isIconOnly
        size="sm"
        variant="flat"
        color={options.kind === 'install' ? 'primary' : 'danger'}
        aria-label={options.label}
        className="shrink-0"
        isDisabled={authorizing || uninstalling}
        isLoading={options.loading}
        onPress={options.onPress}
      >
        {options.kind === 'install' ? (
          <MdInstallDesktop className="text-lg" />
        ) : (
          <MdDeleteForever className="text-lg" />
        )}
      </Button>
    </Tooltip>
  )
  const activeCore = appConfig?.core || elevationStatus?.core || 'mihomo'
  const activeCoreValue =
    activeCore === 'mihomo-specific' && appConfig?.specificVersion
      ? appConfig.specificVersion
      : t(CORE_VERSION_LABEL_KEYS[activeCore] ?? 'mihomo.stableVersion')
  const serviceCoreChipLabel = t('tun.service.coreLabel', { core: activeCoreValue })

  const {
    device = getDefaultMihomoTunDevice(platform),
    stack = DEFAULT_MIHOMO_TUN_CONFIG.stack,
    'auto-route': autoRoute = DEFAULT_MIHOMO_TUN_CONFIG['auto-route'],
    'auto-redirect': autoRedirect = DEFAULT_MIHOMO_TUN_CONFIG['auto-redirect'],
    'auto-detect-interface': autoDetectInterface = DEFAULT_MIHOMO_TUN_CONFIG[
      'auto-detect-interface'
    ],
    'dns-hijack': dnsHijack = DEFAULT_MIHOMO_TUN_CONFIG['dns-hijack'],
    'route-exclude-address': routeExcludeAddress = DEFAULT_MIHOMO_TUN_CONFIG[
      'route-exclude-address'
    ],
    'strict-route': strictRoute = false,
    mtu = DEFAULT_MIHOMO_TUN_CONFIG.mtu
  } = tun || {}
  const [changed, setChanged] = useState(false)
  const [values, originSetValues] = useState({
    device,
    stack,
    autoRoute,
    autoRedirect,
    autoDetectInterface,
    dnsHijack,
    strictRoute,
    routeExcludeAddress,
    mtu: Math.min(Math.max(mtu || 1500, 1), 65535)
  })
  const setValues = (v: typeof values): void => {
    originSetValues(v)
    setChanged(true)
  }
  const normalizedRouteExcludeAddress = values.routeExcludeAddress
    .map((address) => address.trim())
    .filter(Boolean)
  const hasInvalidExcludeAddress = normalizedRouteExcludeAddress.some(
    (address) => !ipCIDRValidator(address)
  )
  const excludeAddressInputs = hasInvalidExcludeAddress
    ? values.routeExcludeAddress
    : [...values.routeExcludeAddress, '']
  const getExcludeAddressError = (address: string): string | undefined => {
    const trimmedAddress = address.trim()
    if (trimmedAddress === '' || ipCIDRValidator(trimmedAddress)) return undefined
    return t('tun.excludeAddress.invalid')
  }

  const handleExcludeAddressChange = (value: string, index: number): void => {
    const newExcludeAddresses = [...values.routeExcludeAddress]
    if (index === newExcludeAddresses.length) {
      if (value.trim() !== '') {
        newExcludeAddresses.push(value)
      }
    } else {
      if (value.trim() === '') {
        newExcludeAddresses.splice(index, 1)
      } else {
        newExcludeAddresses[index] = value
      }
    }
    setValues({ ...values, routeExcludeAddress: newExcludeAddresses })
  }

  const onSave = async (patch: Partial<IMihomoConfig>): Promise<void> => {
    // 内核的 PATCH /configs 里 tun.enable 是非指针 bool：请求体带了 tun 却没带 enable
    // 就会被解析成 false，ReCreateTun 随即把虚拟网卡拆掉。必须显式带上当前开关状态。
    const tunPatch = { enable: tun?.enable ?? false, ...patch.tun }
    if (hasInvalidExcludeAddress) {
      // 存在非法条目时不覆盖已保存的排除地址，避免静默丢弃用户数据；其它 TUN 设置照常保存
      delete tunPatch['route-exclude-address']
    } else {
      // 全部合法：写入去空格、去空项后的列表
      tunPatch['route-exclude-address'] = normalizedRouteExcludeAddress
    }
    try {
      await patchControledMihomoConfig({ ...patch, tun: tunPatch })
      await restartCore()
    } catch (e) {
      showErrorSync(e, t('common.error.updateCoreConfigFailed'))
    } finally {
      setChanged(false)
    }
  }

  return (
    <>
      <BasePage
        title={t('tun.title')}
        header={
          changed && (
            <Button
              size="sm"
              className="app-nodrag"
              color="primary"
              onPress={() =>
                onSave({
                  tun: {
                    device: values.device,
                    stack: values.stack,
                    'auto-route': values.autoRoute,
                    'auto-redirect': values.autoRedirect,
                    'auto-detect-interface': values.autoDetectInterface,
                    'dns-hijack': values.dnsHijack,
                    'strict-route': values.strictRoute,
                    'route-exclude-address': values.routeExcludeAddress,
                    mtu: values.mtu
                  }
                })
              }
            >
              {t('common.save')}
            </Button>
          )
        }
      >
        <SettingCard className="tun-settings">
          {platform === 'win32' && (
            <SettingItem title={t('tun.firewall.title')} divider>
              <Button
                size="sm"
                color="primary"
                isLoading={loading}
                onPress={async () => {
                  setLoading(true)
                  try {
                    await setupFirewall()
                    new Notification(t('tun.notifications.firewallResetSuccess'))
                    await restartCore()
                  } catch (e) {
                    showErrorSync(e, t('common.error.firewallSetupFailed'))
                  } finally {
                    setLoading(false)
                  }
                }}
              >
                {t('tun.firewall.reset')}
              </Button>
            </SettingItem>
          )}
          {platform === 'linux' && elevationStatus && (
            <SettingItem title={t('tun.service.title')} divider>
              <div className="flex items-center gap-2">
                <Chip size="sm" variant="flat" color="default">
                  {serviceCoreChipLabel}
                </Chip>
                {elevationStatus.mode === 'unsupported' ? (
                  <Tooltip content={t('tun.error.linuxSystemdRequired')} placement="bottom-end">
                    <Chip size="sm" variant="flat" color="danger">
                      {t('tun.service.statusUnsupported')}
                    </Chip>
                  </Tooltip>
                ) : (
                  <>
                    <Chip
                      size="sm"
                      variant="flat"
                      color={elevationStatus.authorized ? 'success' : 'warning'}
                    >
                      {elevationStatus.authorized
                        ? t('tun.service.statusReady')
                        : t('tun.service.statusNotReady')}
                    </Chip>
                    {elevationStatus.authorized
                      ? renderElevationActionButton({
                          kind: 'remove',
                          label: t('tun.service.uninstall'),
                          loading: uninstalling,
                          onPress: () => void handleUninstallService()
                        })
                      : renderElevationActionButton({
                          kind: 'install',
                          label: !elevationStatus.serviceReady
                            ? t('tun.service.install')
                            : t('tun.core.auth'),
                          loading: authorizing,
                          onPress: () =>
                            void handleGrantPermissions(
                              !elevationStatus.serviceReady
                                ? 'tun.notifications.serviceInstallSuccess'
                                : 'tun.notifications.coreAuthSuccess'
                            )
                        })}
                  </>
                )}
              </div>
            </SettingItem>
          )}
          {platform === 'darwin' && (
            <SettingItem title={t('tun.core.title')} divider>
              <Button
                size="sm"
                color="primary"
                isDisabled={authorizing}
                isLoading={authorizing}
                onPress={() => handleGrantPermissions('tun.notifications.coreAuthSuccess')}
              >
                {t('tun.core.auth')}
              </Button>
            </SettingItem>
          )}
          {platform === 'darwin' && (
            <SettingItem title={t('tun.dns.autoSet')} divider>
              <Switch
                size="sm"
                isSelected={autoSetDNS}
                onValueChange={async (v) => {
                  await patchAppConfig({ autoSetDNS: v })
                }}
              />
            </SettingItem>
          )}

          <SettingItem title={t('tun.stack.title')} divider>
            <Tabs
              size="sm"
              color="primary"
              selectedKey={values.stack}
              onSelectionChange={(key: Key) => setValues({ ...values, stack: key as TunStack })}
            >
              <Tab key="gvisor" title="gVisor" />
              <Tab key="mixed" title="Mixed" />
              <Tab key="system" title="System" />
              <Tab key="mips" title="Mips" />
            </Tabs>
          </SettingItem>
          <SettingItem title={t('tun.device.title')} divider>
            <Input
              size="sm"
              className="w-25"
              value={values.device}
              placeholder={getDefaultMihomoTunDevice(platform)}
              onValueChange={(v) => {
                setValues({ ...values, device: v })
              }}
            />
          </SettingItem>

          <SettingItem title={t('tun.strictRoute')} divider>
            <Switch
              size="sm"
              isSelected={values.strictRoute}
              onValueChange={(v) => {
                setValues({ ...values, strictRoute: v })
              }}
            />
          </SettingItem>
          <SettingItem title={t('tun.autoRoute')} divider>
            <Switch
              size="sm"
              isSelected={values.autoRoute}
              onValueChange={(v) => {
                setValues({ ...values, autoRoute: v })
              }}
            />
          </SettingItem>
          {platform === 'linux' && (
            <SettingItem title={t('tun.autoRedirect')} divider>
              <Switch
                size="sm"
                isSelected={values.autoRedirect}
                onValueChange={(v) => {
                  setValues({ ...values, autoRedirect: v })
                }}
              />
            </SettingItem>
          )}
          <SettingItem title={t('tun.autoDetectInterface')} divider>
            <Switch
              size="sm"
              isSelected={values.autoDetectInterface}
              onValueChange={(v) => {
                setValues({ ...values, autoDetectInterface: v })
              }}
            />
          </SettingItem>
          <SettingItem title="MTU" divider>
            <Input
              size="sm"
              type="number"
              className="w-25"
              value={values.mtu.toString()}
              min={1}
              onValueChange={(v) => {
                setValues({
                  ...values,
                  mtu: Math.min(Math.max(parseInt(v) || 1500, 1), 65535)
                })
              }}
            />
          </SettingItem>
          <SettingItem title={t('tun.dnsHijack')} divider>
            <Input
              size="sm"
              className="w-[50%]"
              value={values.dnsHijack.join(',')}
              onValueChange={(v) => {
                const arr = v !== '' ? v.split(',') : []
                setValues({ ...values, dnsHijack: arr })
              }}
            />
          </SettingItem>
          <div className="flex flex-col items-stretch">
            <h3 className="mb-2">{t('tun.excludeAddress.title')}</h3>
            {excludeAddressInputs.map((address, index) => (
              <div key={index} className="mb-2 flex">
                <Input
                  fullWidth
                  size="sm"
                  placeholder={t('tun.excludeAddress.placeholder')}
                  value={address}
                  isInvalid={Boolean(getExcludeAddressError(address))}
                  errorMessage={getExcludeAddressError(address)}
                  onValueChange={(v) => handleExcludeAddressChange(v, index)}
                />
                {index < values.routeExcludeAddress.length && (
                  <Button
                    className="ml-2"
                    size="sm"
                    variant="flat"
                    color="warning"
                    onPress={() => handleExcludeAddressChange('', index)}
                  >
                    <MdDeleteForever className="text-lg" />
                  </Button>
                )}
              </div>
            ))}
            {hasInvalidExcludeAddress && (
              <div className="px-1 text-xs text-danger">{t('tun.excludeAddress.notSaved')}</div>
            )}
          </div>
        </SettingCard>
      </BasePage>
    </>
  )
}

export default Tun
