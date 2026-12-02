import React, { useState, useCallback, useMemo } from 'react'
import { Button, Tooltip, Input } from '@heroui/react'
import { IoRefresh, IoCheckmark, IoAdd, IoClose } from 'react-icons/io5'
import { IoMdPulse } from 'react-icons/io'
import { useTranslation } from 'react-i18next'
import useSWRImmutable from 'swr/immutable'
import { measureLatency } from '@renderer/utils/ipc'
import { useAppConfig } from '@renderer/hooks/use-app-config'

interface LatencyTarget {
  name: string
  url: string
  custom?: boolean
}

const DEFAULT_LATENCY_TARGETS: LatencyTarget[] = [
  { name: 'Google', url: 'https://www.google.com/generate_204' },
  { name: 'Cloudflare', url: 'https://www.cloudflare.com/cdn-cgi/trace' },
  { name: 'GitHub', url: 'https://github.com/' }
]
const DEFAULT_LATENCY_URLS = new Set(DEFAULT_LATENCY_TARGETS.map((target) => target.url))

function normalizeLatencyUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null

  const urlText = /^[a-z][a-z\d+\-.]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const url = new URL(urlText)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

function normalizeLatencyTarget(
  value: string | Partial<INetworkLatencyTarget>
): INetworkLatencyTarget | null {
  if (typeof value === 'string') {
    const url = normalizeLatencyUrl(value)
    if (!url) return null
    return { name: getLatencyTargetName(url), url }
  }

  const url = normalizeLatencyUrl(value.url ?? '')
  if (!url) return null
  return { name: value.name?.trim() || getLatencyTargetName(url), url }
}

function normalizeLatencyTargets(
  values: Array<string | Partial<INetworkLatencyTarget>> = []
): INetworkLatencyTarget[] {
  const result: INetworkLatencyTarget[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const target = normalizeLatencyTarget(value)
    if (!target || seen.has(target.url)) continue
    seen.add(target.url)
    result.push(target)
  }
  return result
}

function getLatencyTargetName(url: string): string {
  try {
    return new URL(url).hostname || url
  } catch {
    return url
  }
}

const latencyStyles = {
  success: { text: 'text-success', bar: 'bg-success', badge: 'bg-success/15 text-success' },
  warning: { text: 'text-warning', bar: 'bg-warning', badge: 'bg-warning/15 text-warning' },
  danger: { text: 'text-danger', bar: 'bg-danger', badge: 'bg-danger/15 text-danger' }
}

function getLatencyStyle(latency: number): (typeof latencyStyles)[keyof typeof latencyStyles] {
  if (latency < 100) return latencyStyles.success
  if (latency < 300) return latencyStyles.warning
  return latencyStyles.danger
}

const NetworkLatencyCard: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig } = useAppConfig()
  const [isAddingLatencyTarget, setIsAddingLatencyTarget] = useState(false)
  const [customLatencyName, setCustomLatencyName] = useState('')
  const [customLatencyUrl, setCustomLatencyUrl] = useState('')
  const [customLatencyNameError, setCustomLatencyNameError] = useState(false)
  const [customLatencyUrlError, setCustomLatencyUrlError] = useState(false)

  const customLatencyTargets = useMemo(
    () => normalizeLatencyTargets(appConfig?.networkLatencyTargets),
    [appConfig?.networkLatencyTargets]
  )

  const latencyTargets = useMemo(() => {
    return [
      ...DEFAULT_LATENCY_TARGETS,
      ...customLatencyTargets
        .filter((target) => !DEFAULT_LATENCY_URLS.has(target.url))
        .map((target) => ({ ...target, custom: true }))
    ]
  }, [customLatencyTargets])

  const patchCustomLatencyTargets = useCallback(
    async (targets: Array<string | Partial<INetworkLatencyTarget>>) => {
      await patchAppConfig({
        networkLatencyTargets: normalizeLatencyTargets(targets).filter(
          (target) => !DEFAULT_LATENCY_URLS.has(target.url)
        )
      })
    },
    [patchAppConfig]
  )

  const closeLatencyTargetForm = useCallback(() => {
    setIsAddingLatencyTarget(false)
    setCustomLatencyName('')
    setCustomLatencyUrl('')
    setCustomLatencyNameError(false)
    setCustomLatencyUrlError(false)
  }, [])

  const addCustomLatencyTarget = useCallback(async () => {
    const name = customLatencyName.trim()
    const url = normalizeLatencyUrl(customLatencyUrl)
    setCustomLatencyNameError(!name)
    setCustomLatencyUrlError(!url)
    if (!name || !url) return

    if (!DEFAULT_LATENCY_URLS.has(url)) {
      await patchCustomLatencyTargets([
        ...customLatencyTargets.filter((target) => target.url !== url),
        { name, url }
      ])
    }
    closeLatencyTargetForm()
  }, [
    closeLatencyTargetForm,
    customLatencyName,
    customLatencyTargets,
    customLatencyUrl,
    patchCustomLatencyTargets
  ])

  const openLatencyTargetForm = useCallback(() => {
    setIsAddingLatencyTarget(true)
  }, [])

  const updateCustomLatencyName = useCallback((value: string) => {
    setCustomLatencyName(value)
    setCustomLatencyNameError(false)
  }, [])

  const updateCustomLatencyUrl = useCallback((value: string) => {
    setCustomLatencyUrl(value)
    setCustomLatencyUrlError(false)
  }, [])

  const submitLatencyTargetOnEnter = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      addCustomLatencyTarget()
    },
    [addCustomLatencyTarget]
  )

  const removeCustomLatencyTarget = useCallback(
    async (url: string) => {
      await patchCustomLatencyTargets(
        customLatencyTargets.filter((targetUrl) => targetUrl.url !== url)
      )
    },
    [customLatencyTargets, patchCustomLatencyTargets]
  )

  const {
    data: latencyResults,
    isValidating: testingLatency,
    mutate: refreshLatencies
  } = useSWRImmutable(
    appConfig ? (['network-latency', latencyTargets.map(({ url }) => url)] as const) : null,
    async ([, urls]) => {
      const results = await Promise.all(
        urls.map(async (url) => [url, await measureLatency(url).catch(() => null)] as const)
      )
      return Object.fromEntries(results)
    }
  )

  const successfulLatencies = Object.values(latencyResults ?? {}).filter(
    (latency) => latency !== null
  )
  const averageLatency = successfulLatencies.length
    ? Math.round(
        successfulLatencies.reduce((sum, latency) => sum + latency, 0) / successfulLatencies.length
      )
    : null

  return (
    <div className="rounded-xl border border-foreground/10 bg-content1 p-4 shadow-sm">
      <div className="mb-3.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <IoMdPulse size={18} />
          </div>
          <h3 className="text-[15px] font-semibold">{t('network.latency.title')}</h3>
        </div>
        <div className="flex items-center gap-2">
          {averageLatency !== null && (
            <span
              className={`rounded-md px-2 py-1 text-xs font-semibold ${getLatencyStyle(averageLatency).badge}`}
            >
              {t('network.latency.average')}: {averageLatency}ms
            </span>
          )}
          <Tooltip content={t('network.latency.add')}>
            <Button
              size="sm"
              isIconOnly
              variant={isAddingLatencyTarget ? 'flat' : 'light'}
              className="h-7 w-7 min-w-0"
              aria-label={t('network.latency.add')}
              onPress={openLatencyTargetForm}
            >
              <IoAdd size={16} />
            </Button>
          </Tooltip>
          <Button
            size="sm"
            isIconOnly
            variant="light"
            isLoading={testingLatency}
            isDisabled={testingLatency}
            onPress={() => refreshLatencies()}
            className="h-7 w-7 min-w-0"
          >
            <IoRefresh size={16} />
          </Button>
        </div>
      </div>

      {isAddingLatencyTarget && (
        <div className="mb-3 flex flex-wrap items-start gap-2">
          <Input
            size="sm"
            className="min-w-32 flex-1"
            value={customLatencyName}
            placeholder={t('network.latency.namePlaceholder')}
            aria-label={t('network.latency.namePlaceholder')}
            isInvalid={customLatencyNameError}
            errorMessage={customLatencyNameError ? t('network.latency.invalidName') : undefined}
            onValueChange={updateCustomLatencyName}
            onKeyDown={submitLatencyTargetOnEnter}
          />
          <Input
            size="sm"
            className="min-w-48 flex-[1.5]"
            value={customLatencyUrl}
            placeholder={t('network.latency.urlPlaceholder')}
            aria-label={t('network.latency.urlPlaceholder')}
            isInvalid={customLatencyUrlError}
            errorMessage={customLatencyUrlError ? t('network.latency.invalidUrl') : undefined}
            onValueChange={updateCustomLatencyUrl}
            onKeyDown={submitLatencyTargetOnEnter}
          />
          <Tooltip content={t('common.save')}>
            <Button
              size="sm"
              isIconOnly
              variant="flat"
              color="primary"
              className="h-8 w-8 min-w-0"
              aria-label={t('common.save')}
              onPress={addCustomLatencyTarget}
            >
              <IoCheckmark size={16} />
            </Button>
          </Tooltip>
          <Tooltip content={t('common.cancel')}>
            <Button
              size="sm"
              isIconOnly
              variant="light"
              className="h-8 w-8 min-w-0"
              aria-label={t('common.cancel')}
              onPress={closeLatencyTargetForm}
            >
              <IoClose size={16} />
            </Button>
          </Tooltip>
        </div>
      )}

      <div className="flex flex-col gap-3">
        {latencyTargets.map((target) => {
          const latency = latencyResults?.[target.url]
          const style = latency == null ? undefined : getLatencyStyle(latency)
          return (
            <div key={target.url} className="flex items-center gap-3">
              <span className="w-20 shrink-0 overflow-hidden text-[13px] text-ellipsis whitespace-nowrap">
                {target.name}
              </span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-foreground/10">
                <div
                  className={`h-full rounded-full transition-[width] duration-500 ease-out ${style?.bar ?? 'bg-foreground/20'}`}
                  style={{
                    width: latency == null ? '0%' : `${Math.min((latency / 500) * 100, 100)}%`
                  }}
                />
              </div>
              <span className="w-16 shrink-0 text-right font-mono text-[13px]">
                {latency === undefined && testingLatency ? (
                  <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-foreground/10 border-t-primary" />
                ) : latency === undefined ? (
                  <span className="text-foreground/40">-</span>
                ) : latency === null ? (
                  <span className="text-danger">{t('network.latency.timeout')}</span>
                ) : (
                  <span className={style?.text}>{latency}ms</span>
                )}
              </span>
              {target.custom ? (
                <Tooltip content={t('common.delete')}>
                  <Button
                    size="sm"
                    isIconOnly
                    variant="light"
                    color="danger"
                    className="h-6 w-6 min-w-0 shrink-0"
                    aria-label={t('common.delete')}
                    onPress={() => removeCustomLatencyTarget(target.url)}
                  >
                    <IoClose size={14} />
                  </Button>
                </Tooltip>
              ) : (
                <span className="h-6 w-6 shrink-0" />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export default NetworkLatencyCard
