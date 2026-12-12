export function parseRemoteControllerUrl(input: string): URL | undefined {
  try {
    const url = new URL(input.trim())
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    ) {
      return url
    }
  } catch {
    // The settings form reports invalid addresses.
  }
  return undefined
}

export function isRemoteProxyPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}
