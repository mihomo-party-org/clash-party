import { Button, Input, Switch } from '@heroui/react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { isRemoteProxyPort, parseRemoteControllerUrl } from '../../../../shared/remoteCore'
import SettingCard from '../base/base-setting-card'
import SettingItem from '../base/base-setting-item'

function RemoteCoreForm({
  enabled: initialEnabled = false,
  url: initialUrl = '',
  proxyPort: initialPort = 7890,
  secret: initialSecret = '',
  forwardLocalPort: initialForward = false
}: Partial<IRemoteCoreSettings>): React.JSX.Element {
  const { t } = useTranslation()
  const { selectCore, switchingCore } = useAppConfig()
  const [enabled, setEnabled] = useState(initialEnabled)
  const [url, setUrl] = useState(initialUrl)
  const [port, setPort] = useState(String(initialPort))
  const [secret, setSecret] = useState(initialSecret)
  const [forwardLocalPort, setForwardLocalPort] = useState(initialForward)
  const controller = parseRemoteControllerUrl(url)
  const validPort = isRemoteProxyPort(Number(port))
  const changed =
    enabled !== initialEnabled ||
    url !== initialUrl ||
    port !== String(initialPort) ||
    secret !== initialSecret ||
    forwardLocalPort !== initialForward

  const save = async (): Promise<void> => {
    await selectCore({
      enabled,
      url: controller?.origin ?? initialUrl,
      proxyPort: validPort ? Number(port) : initialPort,
      secret: secret.trim(),
      forwardLocalPort
    })
  }

  return (
    <SettingCard title={t('remoteCore.title')}>
      <SettingItem title={t('remoteCore.enable')} divider>
        <Switch
          size="sm"
          isSelected={enabled}
          onValueChange={setEnabled}
          aria-label={t('remoteCore.enable')}
        />
      </SettingItem>
      {(enabled || !!initialUrl) && (
        <>
          <p className="mb-3 text-sm text-default-500">{t('remoteCore.description')}</p>
          <Input
            className="mb-2"
            label={t('remoteCore.controller')}
            value={url}
            onValueChange={setUrl}
            placeholder="http://192.168.1.10:9090"
            isInvalid={url !== '' && !controller}
            errorMessage={t('remoteCore.invalidEndpoint')}
          />
          <Input
            className="mb-2"
            label={t('remoteCore.proxyPort')}
            value={port}
            onValueChange={setPort}
            inputMode="numeric"
            isInvalid={!validPort}
          />
          <Input
            className="mb-2"
            label={t('remoteCore.secret')}
            type="password"
            value={secret}
            onValueChange={setSecret}
            autoComplete="off"
          />
          <SettingItem title={t('remoteCore.forwardLocalPort')}>
            <Switch
              size="sm"
              aria-label={t('remoteCore.forwardLocalPort')}
              isSelected={forwardLocalPort}
              onValueChange={setForwardLocalPort}
            />
          </SettingItem>
        </>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          color="primary"
          onPress={save}
          isLoading={switchingCore}
          isDisabled={!changed || ((enabled || !!initialUrl) && (!controller || !validPort))}
        >
          {t('remoteCore.save')}
        </Button>
      </div>
    </SettingCard>
  )
}

export default function RemoteCoreConfig(): React.JSX.Element | null {
  const { appConfig } = useAppConfig()
  return appConfig ? <RemoteCoreForm {...appConfig.remoteCore} /> : null
}
