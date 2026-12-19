export type ControllerEndpoint =
  | { type: 'unix'; socketPath: string }
  | { type: 'pipe'; pipePath: string }
  | { type: 'tcp'; host: '127.0.0.1'; port: number; secret?: string }

export function controllerEndpointKey(endpoint: ControllerEndpoint): string {
  switch (endpoint.type) {
    case 'unix':
      return `unix:${endpoint.socketPath}`
    case 'pipe':
      return `pipe:${endpoint.pipePath}`
    case 'tcp':
      return `tcp:${endpoint.host}:${endpoint.port}:${endpoint.secret ?? ''}`
  }
}

export function formatControllerEndpoint(endpoint: ControllerEndpoint): string {
  switch (endpoint.type) {
    case 'unix':
      return endpoint.socketPath
    case 'pipe':
      return endpoint.pipePath
    case 'tcp':
      return `http://${endpoint.host}:${endpoint.port}`
  }
}

export function controllerCliArgs(endpoint: ControllerEndpoint): string[] {
  switch (endpoint.type) {
    case 'unix':
      return ['-ext-ctl-unix', endpoint.socketPath]
    case 'pipe':
      return ['-ext-ctl-pipe', endpoint.pipePath]
    case 'tcp':
      return ['-ext-ctl', `${endpoint.host}:${endpoint.port}`]
  }
}
