import { DEFAULT_MIHOMO_PORTS } from '../../shared/appConfig'

export interface LocalProxyPorts {
  // port that takes HTTP proxy requests
  http?: number
  // port that takes SOCKS5
  socks?: number
}

// The mixed port serves both HTTP and SOCKS5, and everything that points other programs at the
// core (system proxy, PAC script, "Copy env") used it alone. Core Settings can turn it off
// (mixed-port 0) and keep the separate HTTP and SOCKS ports; these then pointed at port 0 and no
// traffic reached the core (#1572). Use the separate ports when the mixed port is off.
export function localProxyPorts(config: Partial<IMihomoConfig>): LocalProxyPorts {
  const {
    'mixed-port': mixed = DEFAULT_MIHOMO_PORTS.mixed,
    'socks-port': socks = DEFAULT_MIHOMO_PORTS.socks,
    port: http = DEFAULT_MIHOMO_PORTS.http
  } = config
  if (mixed > 0) return { http: mixed, socks: mixed }
  return { http: http > 0 ? http : undefined, socks: socks > 0 ? socks : undefined }
}

// PAC scripts name the port as %mixed-port%, for both PROXY and SOCKS5 entries (the default
// script does). Fill a SOCKS entry with the SOCKS port and anything else with the HTTP port, so a
// script keeps working when the mixed port is off. With the mixed port on both are the same.
export function fillPacPorts(script: string, { http, socks }: LocalProxyPorts): string {
  if (!http && !socks) {
    return script.replace(/\b(?:PROXY|HTTP|HTTPS|SOCKS5?)\s+[^;"']*?:%mixed-port%/gi, 'DIRECT')
  }
  if (http && !socks) {
    return script
      .replace(/SOCKS5?\s+[^;"']*?:%mixed-port%\s*;\s*/gi, '')
      .replace(/SOCKS5?\s+[^;"']*?:%mixed-port%/gi, 'DIRECT')
      .replaceAll('%mixed-port%', String(http))
  }
  if (!http && socks) {
    return script
      .replace(/(?:PROXY|HTTP|HTTPS)\s+[^;"']*?:%mixed-port%\s*;\s*/gi, '')
      .replace(/(?:PROXY|HTTP|HTTPS)\s+[^;"']*?:%mixed-port%/gi, 'DIRECT')
      .replace(/(SOCKS5?\s+[^;"']*?:)%mixed-port%/gi, (_match, entry: string) => {
        return `${entry}${socks}`
      })
      .replaceAll('%mixed-port%', String(socks))
  }
  return script
    .replace(/(SOCKS5?\s+[^;"']*?:)%mixed-port%/gi, (_match, entry: string) => {
      return `${entry}${socks ?? http ?? 0}`
    })
    .replaceAll('%mixed-port%', String(http ?? socks ?? 0))
}
