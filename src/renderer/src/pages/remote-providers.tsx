import { Button, Card, CardBody, Chip, Spinner } from '@heroui/react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { IoMdRefresh } from 'react-icons/io'
import useSWR from 'swr'
import BasePage from '@renderer/components/base/base-page'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useGroups } from '@renderer/hooks/use-groups'
import { useRules } from '@renderer/hooks/use-rules'
import { calcTraffic } from '@renderer/utils/calc'
import { showError } from '@renderer/utils/error-display'
import {
  mihomoProxyProviders,
  mihomoRuleProviders,
  mihomoUpdateProxyProviders,
  mihomoUpdateRuleProviders
} from '@renderer/utils/ipc'

type Provider = IMihomoProxyProvider | IMihomoRuleProvider

export default function RemoteProviders({ rules }: { rules: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const { appConfig } = useAppConfig()
  const { mutate: refreshGroups } = useGroups()
  const { rules: activeRules, mutate: refreshRules } = useRules()
  const [updating, setUpdating] = useState<string>()
  const { data, error, mutate, isValidating } = useSWR(
    rules ? 'mihomoRuleProviders' : 'mihomoProxyProviders',
    async (): Promise<IMihomoProxyProviders | IMihomoRuleProviders> =>
      rules ? mihomoRuleProviders() : mihomoProxyProviders(),
    { shouldRetryOnError: false }
  )
  const items: Provider[] = Object.values(data?.providers ?? {})
  const providers = items.filter((item) => item.vehicleType !== 'Compatible')
  const embedded = items.filter((item) => item.vehicleType === 'Compatible')
  const refresh = async (): Promise<void> => {
    await Promise.all([mutate(), rules ? refreshRules() : refreshGroups()])
  }
  const update = async (name: string): Promise<void> => {
    setUpdating(name)
    try {
      if (rules) await mihomoUpdateRuleProviders(name)
      else await mihomoUpdateProxyProviders(name)
      await refresh()
    } catch (error) {
      await showError(error)
    } finally {
      setUpdating(undefined)
    }
  }

  return (
    <BasePage
      title={t(rules ? 'resources.ruleProviders.title' : 'remoteCore.profiles')}
      header={
        <Button
          className="app-nodrag"
          size="sm"
          variant="flat"
          isLoading={isValidating}
          startContent={<IoMdRefresh />}
          onPress={refresh}
        >
          {t('common.refresh')}
        </Button>
      }
    >
      <div className="flex flex-col gap-2 p-2">
        <Card>
          <CardBody className="gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="break-all">{appConfig?.remoteCore?.url}</strong>
              {data && !error && (
                <Chip size="sm" variant="flat" color="primary">
                  {t('remoteCore.sources', { count: providers.length })}
                </Chip>
              )}
            </div>
            {error ? (
              <p role="alert" className="text-danger text-sm">
                {String(error)}
              </p>
            ) : !data ? (
              <Spinner size="sm" />
            ) : (
              <p className="text-sm text-default-500">
                {rules
                  ? t('remoteCore.rules', { count: activeRules?.rules.length ?? 0 })
                  : t(
                      embedded.length
                        ? 'remoteCore.embeddedDescription'
                        : 'remoteCore.sourcesDescription'
                    )}
              </p>
            )}
          </CardBody>
        </Card>
        {!error &&
          providers.map((provider) => {
            const usage = 'subscriptionInfo' in provider ? provider.subscriptionInfo : undefined
            return (
              <Card key={provider.name}>
                <CardBody className="gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="break-all font-semibold">{provider.name}</h3>
                    {provider.vehicleType === 'HTTP' && (
                      <Button
                        size="sm"
                        color="primary"
                        variant="flat"
                        isLoading={updating === provider.name}
                        isDisabled={updating !== undefined}
                        onPress={() => update(provider.name)}
                      >
                        {t('remoteCore.update')}
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2 text-sm text-default-500">
                    <span>{provider.vehicleType}</span>
                    <span>
                      {'ruleCount' in provider
                        ? t('remoteCore.ruleCount', { count: provider.ruleCount })
                        : t('remoteCore.nodeCount', { count: provider.proxies?.length ?? 0 })}
                    </span>
                    {provider.updatedAt && !provider.updatedAt.startsWith('0001') && (
                      <time>{new Date(provider.updatedAt).toLocaleString()}</time>
                    )}
                    {usage && usage.Total > 0 && (
                      <span>
                        {calcTraffic(usage.Upload + usage.Download)} / {calcTraffic(usage.Total)}
                      </span>
                    )}
                    {usage && usage.Expire > 0 && (
                      <span>{new Date(usage.Expire * 1000).toLocaleDateString()}</span>
                    )}
                  </div>
                </CardBody>
              </Card>
            )
          })}
        {!error && embedded.length > 0 && (
          <Card>
            <CardBody>
              <h3 className="mb-2 font-semibold">
                {t('remoteCore.embedded', { count: embedded.length })}
              </h3>
              {embedded.map((item) => (
                <div
                  key={item.name}
                  className="flex items-center justify-between gap-2 border-t border-divider py-2 text-sm"
                >
                  <span className="min-w-0 break-all">{item.name}</span>
                  <span className="shrink-0 text-default-500">
                    {t('remoteCore.nodeCount', {
                      count: 'proxies' in item ? (item.proxies?.length ?? 0) : 0
                    })}
                  </span>
                </div>
              ))}
            </CardBody>
          </Card>
        )}
      </div>
    </BasePage>
  )
}
