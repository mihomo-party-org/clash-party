import React, { useState, useEffect, useCallback, useRef } from 'react'
import { Button, Select, SelectItem, Chip, Tooltip } from '@heroui/react'
import {
  IoRefresh,
  IoCopyOutline,
  IoCheckmark,
  IoEyeOutline,
  IoEyeOffOutline
} from 'react-icons/io5'
import { IoMdGlobe } from 'react-icons/io'
import { useTranslation } from 'react-i18next'
import { fetchIPInfo } from '@renderer/utils/ipc'
import { useAppConfig } from '@renderer/hooks/use-app-config'

type IPProvider = 'ip.sb' | 'ipwho.is' | 'ipapi.is' | 'internetdata' | 'ip2location'

interface IPInfo {
  ip: string
  country?: string
  countryCode?: string
  city?: string
  region?: string
  asn?: number
  org?: string
  isp?: string
  isProxy?: boolean
  isVPN?: boolean
  timezone?: string
  latitude?: number
  longitude?: number
}

const IP_ENDPOINTS: Record<IPProvider, string> = {
  'ip.sb': 'https://api.ip.sb/geoip',
  'ipwho.is': 'https://ipwho.is/',
  'ipapi.is': 'https://api.ipapi.is/',
  internetdata: 'https://api.internetdata.io/myip',
  ip2location: 'https://api.ip2location.io/'
}

const CountryFlag: React.FC<{ code?: string; className?: string }> = ({ code, className }) => {
  if (!code || code.length !== 2) return null
  return (
    <span
      className={`fi fi-${code.toLowerCase()} rounded-sm ${className ?? ''}`}
      style={{ fontSize: '1rem', lineHeight: 1 }}
    />
  )
}

function parseProvider(provider: IPProvider, data: Record<string, unknown>): IPInfo {
  if (provider === 'ip.sb') {
    return {
      ip: data.ip as string,
      country: data.country as string | undefined,
      countryCode: data.country_code as string | undefined,
      city: data.city as string | undefined,
      asn: data.asn as number | undefined,
      org: data.asn_organization as string | undefined,
      latitude: data.latitude as number | undefined,
      longitude: data.longitude as number | undefined
    }
  }
  if (provider === 'ipwho.is') {
    const conn = data.connection as Record<string, unknown> | undefined
    const tz = data.timezone as Record<string, unknown> | undefined
    return {
      ip: data.ip as string,
      country: data.country as string | undefined,
      countryCode: data.country_code as string | undefined,
      city: data.city as string | undefined,
      region: data.region as string | undefined,
      asn: conn?.asn as number | undefined,
      org: conn?.org as string | undefined,
      isp: conn?.isp as string | undefined,
      timezone: tz?.id as string | undefined,
      latitude: data.latitude as number | undefined,
      longitude: data.longitude as number | undefined
    }
  }
  if (provider === 'internetdata') {
    const loc = data.location as Record<string, unknown> | undefined
    const asn = data.asn as Record<string, unknown> | undefined
    const company = data.company as Record<string, unknown> | undefined
    return {
      ip: data.ip as string,
      country: loc?.country_name as string | undefined,
      countryCode: loc?.country as string | undefined,
      city: loc?.city as string | undefined,
      region: loc?.region as string | undefined,
      asn: asn?.asn as number | undefined,
      org: (company?.name ?? asn?.name) as string | undefined,
      timezone: loc?.timezone as string | undefined,
      latitude: loc?.latitude as number | undefined,
      longitude: loc?.longitude as number | undefined
    }
  }
  if (provider === 'ip2location') {
    const asn = Number(data.asn)
    return {
      ip: data.ip as string,
      country: data.country_name as string | undefined,
      countryCode: data.country_code as string | undefined,
      city: data.city_name as string | undefined,
      region: data.region_name as string | undefined,
      asn: Number.isFinite(asn) && asn > 0 ? asn : undefined,
      org: data.as as string | undefined,
      timezone: data.time_zone as string | undefined,
      latitude: data.latitude as number | undefined,
      longitude: data.longitude as number | undefined
    }
  }
  const loc = data.location as Record<string, unknown> | undefined
  const asn = data.asn as Record<string, unknown> | undefined
  return {
    ip: data.ip as string,
    country: loc?.country as string | undefined,
    countryCode: loc?.country_code as string | undefined,
    city: loc?.city as string | undefined,
    region: loc?.state as string | undefined,
    asn: asn?.asn as number | undefined,
    org: asn?.org as string | undefined,
    isProxy: data.is_proxy as boolean | undefined,
    isVPN: data.is_vpn as boolean | undefined,
    timezone: loc?.timezone as string | undefined,
    latitude: loc?.latitude as number | undefined,
    longitude: loc?.longitude as number | undefined
  }
}

const providers: { value: IPProvider; label: string }[] = [
  { value: 'ip.sb', label: 'IP.SB' },
  { value: 'ipwho.is', label: 'ipwho.is' },
  { value: 'ipapi.is', label: 'ipapi.is' },
  { value: 'internetdata', label: 'InternetData' },
  { value: 'ip2location', label: 'IP2Location.io' }
]

interface InfoRowProps {
  label: string
  value: React.ReactNode
  mono?: boolean
}

const InfoRow: React.FC<InfoRowProps> = ({ label, value, mono }) => (
  <div className="flex items-start justify-between gap-3">
    <span className="shrink-0 text-[13px] text-foreground/60">{label}</span>
    <span
      className={`min-w-0 text-right text-[13px] font-medium wrap-anywhere ${mono ? 'font-mono' : ''}`}
    >
      {value}
    </span>
  </div>
)

const NetworkIPCard: React.FC = () => {
  const { t } = useTranslation()
  const { appConfig, patchAppConfig } = useAppConfig()
  const [provider, setProvider] = useState<IPProvider>(
    (appConfig?.networkIPProvider as IPProvider) ?? 'ip.sb'
  )
  const fetchIdRef = useRef(0)
  const [ipInfo, setIpInfo] = useState<IPInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [hidden, setHidden] = useState(false)

  const fetchIP = useCallback(
    async (p?: IPProvider) => {
      const target = p ?? provider
      const currentFetchId = ++fetchIdRef.current
      setLoading(true)
      setError(null)
      try {
        const data = await fetchIPInfo(IP_ENDPOINTS[target])
        if (currentFetchId !== fetchIdRef.current) return
        setIpInfo(parseProvider(target, data as Record<string, unknown>))
      } catch (e) {
        if (currentFetchId !== fetchIdRef.current) return
        setError(e instanceof Error ? e.message : t('network.fetchFailed'))
        setIpInfo(null)
      } finally {
        if (currentFetchId === fetchIdRef.current) {
          setLoading(false)
        }
      }
    },
    [provider, t]
  )

  useEffect(() => {
    fetchIP()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleCopy = useCallback(() => {
    if (!ipInfo?.ip) return
    navigator.clipboard.writeText(ipInfo.ip)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [ipInfo?.ip])

  return (
    <div className="rounded-xl border border-foreground/10 bg-content1 p-4 shadow-sm">
      {/* 卡片 Header */}
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <IoMdGlobe size={18} />
          </div>
          <h3 className="text-[15px] font-semibold">{t('network.ipCard.title')}</h3>
        </div>
        <div className="flex items-center gap-1.5">
          <Select
            size="sm"
            className="w-36"
            selectedKeys={[provider]}
            onSelectionChange={(keys) => {
              const val = Array.from(keys)[0] as IPProvider
              if (val) {
                setProvider(val)
                patchAppConfig({ networkIPProvider: val })
                fetchIP(val)
              }
            }}
          >
            {providers.map((p) => (
              <SelectItem key={p.value}>{p.label}</SelectItem>
            ))}
          </Select>
          <Button
            size="sm"
            isIconOnly
            variant="light"
            isLoading={loading}
            onPress={() => fetchIP()}
            className="h-7 w-7 min-w-0"
          >
            <IoRefresh size={16} />
          </Button>
        </div>
      </div>

      {/* 加载中 */}
      {loading && !ipInfo && (
        <div className="flex justify-center py-6">
          <span className="h-6 w-6 animate-spin rounded-full border-2 border-foreground/10 border-t-primary" />
        </div>
      )}

      {/* 错误 */}
      {error && (
        <div className="rounded-lg border border-danger/20 bg-danger/10 p-3 text-[13px] text-danger">
          {error}
        </div>
      )}

      {/* IP 信息 */}
      {ipInfo && (
        <div className="flex flex-col gap-2.5">
          {/* IP 地址高亮行（负 margin 贴边） */}
          <div className="-mx-1 -mt-1 mb-1 flex items-center justify-between gap-3 rounded-lg border border-primary/20 bg-primary/8 px-2.5 py-2">
            <span className="shrink-0 text-[13px] text-foreground/60">
              {t('network.ipAddress')}
            </span>
            <div className="flex items-center gap-1.5">
              <span className="overflow-hidden text-right font-mono text-[13px] font-semibold text-primary text-ellipsis whitespace-nowrap">
                {hidden ? '••••••••••••••' : ipInfo.ip}
              </span>
              <button
                onClick={() => setHidden((h) => !h)}
                className="shrink-0 text-primary/60 hover:text-primary transition-colors"
              >
                {hidden ? <IoEyeOffOutline size={14} /> : <IoEyeOutline size={14} />}
              </button>
              <Tooltip content={copied ? t('network.copied') : t('network.copy')}>
                <button
                  onClick={handleCopy}
                  className="shrink-0 text-primary/60 hover:text-primary transition-colors"
                >
                  {copied ? <IoCheckmark size={14} /> : <IoCopyOutline size={14} />}
                </button>
              </Tooltip>
            </div>
          </div>

          {ipInfo.country && (
            <InfoRow
              label={t('network.country')}
              value={
                <span className="flex items-center justify-end gap-1.5">
                  <CountryFlag code={ipInfo.countryCode} />
                  <span className="min-w-0">{ipInfo.country}</span>
                </span>
              }
            />
          )}
          {ipInfo.region && <InfoRow label={t('network.region')} value={ipInfo.region} />}
          {ipInfo.city && <InfoRow label={t('network.city')} value={ipInfo.city} />}
          {ipInfo.timezone && <InfoRow label={t('network.timezone')} value={ipInfo.timezone} />}
          {ipInfo.latitude != null && ipInfo.longitude != null && (
            <InfoRow
              label={t('network.coordinates')}
              value={`${ipInfo.latitude.toFixed(4)}, ${ipInfo.longitude.toFixed(4)}`}
              mono
            />
          )}
          {ipInfo.asn != null && <InfoRow label="ASN" value={`AS${ipInfo.asn}`} mono />}
          {ipInfo.org && <InfoRow label={t('network.organization')} value={ipInfo.org} />}
          {ipInfo.isp && <InfoRow label="ISP" value={ipInfo.isp} />}

          {(ipInfo.isProxy !== undefined || ipInfo.isVPN !== undefined) && (
            <div className="flex items-center justify-between gap-3">
              <span className="shrink-0 text-[13px] text-foreground/60">
                {t('network.proxyDetection')}
              </span>
              <div className="flex gap-1">
                {ipInfo.isProxy && (
                  <Chip
                    size="sm"
                    color="warning"
                    variant="flat"
                    classNames={{ content: 'text-[11px] font-semibold uppercase' }}
                  >
                    Proxy
                  </Chip>
                )}
                {ipInfo.isVPN && (
                  <Chip
                    size="sm"
                    color="warning"
                    variant="flat"
                    classNames={{ content: 'text-[11px] font-semibold uppercase' }}
                  >
                    VPN
                  </Chip>
                )}
                {!ipInfo.isProxy && !ipInfo.isVPN && (
                  <Chip
                    size="sm"
                    color="success"
                    variant="flat"
                    classNames={{ content: 'text-[11px] font-semibold uppercase' }}
                  >
                    {t('network.clean')}
                  </Chip>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {!loading && !error && !ipInfo && (
        <div className="py-6 text-center text-sm text-foreground/50">{t('network.noData')}</div>
      )}
    </div>
  )
}

export default NetworkIPCard
